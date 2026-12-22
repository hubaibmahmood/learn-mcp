# Tenancy decision record (step 07)

Status: **accepted**. Instructions 3 and 4 are built: the tenant context (`src/tenant.ts`), `control.tenants` (migrations 0008 and 0009), the router (`src/for-tenant.ts`), `npm run db:migrate-all` and the helpers. Settings, KV and the other items below are still to come. This file records which isolation model each kind of company gets, why, and where this server touches company data, so the code changes in the next instructions have a plan to follow.

Sources: the Neon [multitenancy guide](https://neon.com/docs/guides/multitenancy), book lessons 18.12 (what else carries the company), 19.7 (three ways to keep data apart) and 19.9 (one company per transaction), and the step 6 code as it stands.

## 1. The three models

| | Shared schema + row-level security (RLS) | Schema per tenant | Database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **How it works** | One set of tables, `org_id` on every row, a policy per table, the company set per transaction with `set_config('app.tenant_id', $1, true)`. This is what step 6 built. | One Postgres schema per company in one database; the connection's `search_path` picks it. | One database per company. On Neon the guide prefers a **project** per company (own compute, own storage). |
| **Isolation** | Good, but it is one policy per table: it only holds if every table has it and every request sets the company. A missing filter fails closed (zero rows), which is why RLS is forced. Weakest of the three. | Moderate. A forgotten filter is **not** caught: the query just reads whatever schema the connection points to. | Strongest. A bug in a query cannot reach another company's rows, because they are not in that database. |
| **Cost** | Lowest. A new company is a few rows. | Same infrastructure as shared, plus catalog size: thousands of schemas strain Postgres's catalog. Neon says it saves nothing over separate databases. | Highest per company. Neon's scale-to-zero makes idle projects nearly free, but active ones each bill compute. Plan limits: 100 projects (Launch), 1,000 (Scale) per the guide. |
| **Migrations** | One migration run for everyone. Simple. | Run once **per schema**; a failure half-way leaves tenants on different versions. | Run once **per database**; needs a fleet script, ordering and a "which version is each tenant on" record. |
| **Noisy neighbours** | The real weakness. One company's heavy query shares compute, cache and connections with all the others. Mitigate with statement timeouts (already `8s`), indexes with `org_id` first, and moving the heavy company out. | Same shared compute as shared tables. | None. Each company has its own compute, and one company's spike does not reach the rest. |
| **Backups and restore** | Whole database only. Restoring one company means restoring a copy and copying rows back. | Whole database; a single schema restore is manual. | Per company, point-in-time, with no effect on anyone else. |
| **Compliance** | Hard to promise "your data sits in region X, apart from others", and hard to prove deletion, because rows sit beside other companies' rows. Export and delete go by `org_id`. | Slightly easier to show a boundary, but access control per schema grows complex. | Easiest: pick the region, give the company its own credentials, back up and delete it on its own schedule. |
| **Neon's own advice** | "We still recommend the project-per-user route if possible" for SaaS. | "We generally don't recommend this approach for SaaS applications." | Recommended, especially for strong isolation. |

## 2. Decision

1. **Default tier, `shared`: shared schema with RLS.** This is the right start for the many small distributors in Stockroom's story: the cheapest model, one migration path, and step 6 already forces RLS on every table and sets the company per transaction. Lesson 19.7's rule applies: start every company here and move one only for a reason you could write into a contract.
2. **Enterprise tier, `dedicated`: its own Neon database.** For the large retailer that insists on its own database. Reasons that justify the move: a contract that fixes where its data lives, a size that would slow other companies, or a need for its own backup schedule. It gets its own Hyperdrive config pointing at its own database, but the **same tables, the same migrations and the same RLS**. RLS stays on in the dedicated database as a second guard, and the same tool code runs on both.
3. **Schema per tenant is rejected.** It has the cost of shared tables without RLS's safety net (a forgotten filter fails open, not closed), and it has the migration pain of a database per company without its isolation. Neon also advises against it. It would only be revisited for a company that needs an isolated copy but cannot get its own database.
4. **Neon project vs database for the enterprise tier.** The guide recommends a project per customer. For this bootcamp, one extra **Neon branch/database** is enough to prove the pattern, and a real deployment would use a project per enterprise company for region and billing separation. This choice is recorded here so it is not a surprise later.

What stays true in every model: the company comes only from the verified token, the router (not the tool) picks the database, no tool takes a company id as input, and tools never know which tier they run on.

### Costs we accept

- A dedicated company means a **static Hyperdrive binding**: Worker bindings are fixed at deploy time, so adding an enterprise company needs a config change, a new Hyperdrive config (you run `npx cf hyperdrive create`, because it holds a password) and a deploy. The `tenants.database_binding` column maps a company to the binding's name. Onboarding is therefore a short runbook, not a click.
- Every migration must run against **every** tenant database. An npm script will run `db:migrate` across all of them and report which ones failed; a company on an old version is a bug.
- Cross-tenant tests have to run against both a shared and a dedicated company.

## 3. Everywhere this server touches company data

Step 6 has **no resources, no prompts and no KV** (those belonged to steps 3 and 4 and were dropped when the notes store left in step 5). The list is therefore shorter than the brief's wording; the KV row is for the new settings cache that instruction 5 adds.

| # | Where | What it touches today | Tenant context today | Plan |
| --- | --- | --- | --- | --- |
| 1 | `/mcp` entry, `src/index.ts` | Reads `org_id` from the verified token, loads the role from D1 on every request, builds `Caller` | Already correct: company from the token only, membership and role re-checked every request | Replace `Caller` with one **tenant module** that returns `{ orgId, userId, role, tier, requestId }` once per request, and pass that as the only context. Add `tier` from the `tenants` table, and `requestId` for logs and the later `TenantEnvelope`. |
| 2 | Tools `list_orders`, `get_sales_summary`, `create_order` (`order-tools.ts`) | `sales.orders`, `order_items`, `customers`, `products`, `categories` | `forTenant(ctx, …)`; every query also has `WHERE org_id = $1`; RLS forced | Keep. `forTenant` becomes the **tenant router**: shared tier uses the shared Hyperdrive and `set_config` per transaction; dedicated tier uses its own Hyperdrive. Tool code does not change. `create_order` keeps `{ write: true }`. |
| 3 | Tools `describe_schema`, `answer_business_question`, `compare_designs` (`sales-tools.ts`) | `information_schema` structure, `staging.flat_sales_1nf`, and queries in `queries.ts` | Go through `forTenant`; every query filters `org_id = $1` | Same as above. `describe_schema` shows structure, not rows, but on a dedicated database it must come from that database. Add it to the matrix test. |
| 4 | Tool `list_company_members` (`members.ts`) | D1 `member` and `user` tables | Admin check on the live role; filtered by `caller.orgId` | Keep. The auth database is **shared by all companies** and is not under RLS, so the `organizationId = ?` filter is the only guard: add a test that an admin of company A never sees B's members. Later tools (`invite_member`, `remove_member`) follow the same rule and check admin themselves. |
| 5 | Tool `whoami` | The caller only | Caller | Add `tier` to what it reports; never print another company's data. |
| 6 | New tools in this step: `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` | Settings in Neon, invitations and members in D1 | Not built yet | Same rules: no company or user id as input, company from the tenant context, admin role checked per call, annotations set. Settings live in Neon under RLS. |
| 7 | **Resources** | None in this step | n/a | If one is added later (a note or an order by URI), its URI must carry **no** company, resolve the company from the token and run through the router. A guessed URI for another company must give the same "not found" as a missing one. |
| 8 | **Prompts** | None in this step | n/a | A prompt returns text only. If it ever embeds company data it must read it through the router, and a list or read result that depends on the caller carries `cacheScope: "private"`. |
| 9 | **Workers KV** (new: company settings cache) | Not present yet | n/a | Needs a **new KV namespace** `learn-mcp-step-07-settings` (you create it with `npx cf kv namespaces create --title …`). Every key is built by `tenantKey(ctx, "settings")` → `org:<orgId>:settings`. Clear the key on update, and set a short TTL as a backstop. No raw `env.KV.get(...)` outside the helper (a static scan test, as `query-check` does for SQL). |
| 10 | **Logs** | `console.error("sales tool failed:" …)`, `"order tool failed:"` and `"database connection error:"` | Messages carry no company, so a log line can't be tied to one | Add one `logEvent(ctx, …)` helper used by every tool call: `orgId`, `userId`, `requestId`, tool, outcome, duration, and **never** inputs, results, tokens or row values (lesson 18.12, rule 6). Replace the three `console.error` calls with it. |
| 11 | **Pagination handles** | `list_orders` pages | Check `pages.ts` / `order-tools.ts` when coding | Lesson 18.12 rule 4: a page handle records company **and** person and is refused for anyone else. Confirm that is the case; add a test with A's handle used by B. |
| 12 | **Rate limits** | Better Auth `rateLimit` in D1, window 60 s, max 100 | Counts by caller address, not by company | Lesson 18.12 rule 5 wants a per-company limit with a smaller per-person limit. Out of scope for the first pass of step 7, listed here so it is not forgotten (step 16 or 20). |
| 13 | **Better Auth data in D1** | `user`, `session`, `member`, `organization`, `invitation`, OAuth tokens | Global tables; the tenant is a column | Not RLS-protected (D1 has none). Every query we write is filtered by company, and tests prove it. |
| 14 | **Migrations and seed** (`db/`) | Owner connection from `.db.env` | Owner is forced under RLS, so seed/copy-demo set the company | New script: run the numbered migrations on the shared database **and** every dedicated database from the `tenants` table. Seeding stays per company. |
| 15 | **Hyperdrive** (`cloudflare.config.ts`) | One binding, caching **off** | Caching off because the cache keys on SQL text and parameters, not on `set_config` (lesson 19.9) | One more binding per dedicated company, also caching off, and still no connection string in the Worker. |
| 16 | **Later steps** (not touched now) | Durable Objects, queues, Workflows, tasks, events | n/a | They will receive `tenantObjectName(ctx)` and `TenantEnvelope` from this step's helpers and re-check membership before each consequential action. |

## 4. Plan for the tenant context

1. **One module, `src/tenant.ts`.** It takes the verified claims and returns `TenantContext = { orgId, userId, role, tier, requestId }`. It reads the role from D1 and the tier from the `tenants` table on every request, so removal, demotion and a tier change all take effect on the next call. The only place it is built is `index.ts`, after sign-in.
2. **One router, `forTenant`.** It picks the database from `tier`: shared → shared Hyperdrive plus `set_config('app.tenant_id', $1, true)` in a transaction; dedicated → that company's Hyperdrive, with the company set the same way so the same policies hold. A company with **no row** in `control.tenants` is on the shared tier, because every new company is created at sign-in with no row. A dedicated row must name a binding (a database check enforces it), and a dedicated company whose binding is missing from the Worker is refused with a clear error, never sent to the shared database. If the tier lookup itself fails, the request is refused with a 503 (fail closed).
3. **Helpers, with unit tests:** `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)`, the `TenantEnvelope` type and `logEvent`. Tools and later steps use these and never build a key by hand.
4. **Tenants table (decided: shared Neon database, built in migration 0008).** `control.tenants(org_id, tier, database_binding)`, in its own `control` schema so the business-data checks stay about business tables. It has RLS forced with the same policy as every company table, so a company can only read its own row, and the connector role may only SELECT. The router must read it before it knows which database to use, so it cannot sit under the same per-company RLS policy; the connector gets read-only access to it and the owner writes it. *Decision to confirm:* this table in Neon (as the step README asks) rather than D1.
5. **Guards that fail the build, not just the review:** extend `test/query-check.ts` so it also flags a KV call that is not built with `tenantKey`, a Hyperdrive connection string used outside the router, and a tool input named `org_id`, `orgId`, `user_id` or `userId`.
6. **Tests (`test/tenancy/`):** two companies, one shared and one dedicated, and for each tool, resource and prompt an attempt to reach the other company's data that must fail, plus a removed member, a demoted admin and a pooled connection reused after COMMIT. The results are written back into this file.

## 5. Answers (21 December 2026)

1. `tenants` lives in the shared Neon database. Done.
2. The step asks for a dedicated Neon **database**, so a second database is enough for this step; a real deployment would use a Neon **project** per enterprise company, as Neon's guide prefers.
3. Per-company rate limits wait for a later step.

## 5b. Original questions

- Confirm the `tenants` table lives in the shared Neon database (item 4 above).
- For the dedicated company, is a second **database** on the `step-07` Neon project enough for this step, or do you want a separate Neon **project** as the guide recommends? A database is quicker to set up and costs nothing extra; a project proves the real enterprise shape.
- Per-company rate limits (item 12): leave for a later step, or add now?

## 6. The router and the dedicated database (built)

- **Router.** `forTenant` picks the connection string from the tenant: shared uses the `HYPERDRIVE` binding, dedicated uses the binding named in `control.tenants.database_binding`. Names must look like `HYPERDRIVE_<NAME>`, so a bad row cannot point the router at the sign-in database or a secret. A dedicated company whose binding is missing or malformed gets an error, never the shared database. A test fails if a tool file mentions the tier, the binding, `connectionString` or Hyperdrive.
- **Placement lookup.** `lookupPlacement` reads the company's own row in the shared database (RLS: a company sees only its own row). No row means shared. If the lookup fails the request gets a 503.
- **Same migrations everywhere.** Migration 0009 gives the connector role in each database exactly the rights it has in the shared one, and removes the stray `stockroom_step6_app` role that migration 0005 would otherwise create in a second database on the same server (roles belong to the server, not to one database). It also lifts FORCE from `control.tenants` only, so the owner can list every dedicated company.
- **`npm run db:migrate-all`** migrates the shared database first, then every dedicated database listed in `control.tenants`. Each one needs `MIGRATE_DATABASE_URL_<BINDING>` in `.db.env`. A database that is missing or fails is reported and the others still run; the script exits with an error if any failed.
- **Onboarding a dedicated company (runbook).** (1) Create the database. (2) Add its owner string to `.db.env` as `MIGRATE_DATABASE_URL_HYPERDRIVE_<NAME>`. (3) `npm run db:migrate-all`. (4) Create its Hyperdrive config, caching off, and add a `HYPERDRIVE_<NAME>` binding to `cloudflare.config.ts`. (5) Deploy. (6) As the owner, in the shared database: `INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('<orgId>', 'dedicated', 'HYPERDRIVE_<NAME>');`. Step 6 last, so no request is routed to a database that is not ready. (7) Seed or import the company's data into its database.

## 7. What you do by hand

See the thread: create the `enterprise` database, run `db:migrate-all`, create its Hyperdrive config, fill in the id, deploy, then register the company.

## 8. Cross-tenant test results (21 December 2026)

`test/tenancy/` holds 46 tests in four files, run by `npm test` with the rest (216 tests in all, 23 files, in the cloud container). Two real companies are built through the real sign-in: **A** on the shared tier and **B** on the dedicated tier (its rows exist only in the dedicated database, its `control.tenants` row names `HYPERDRIVE_ENTERPRISE`). Each company has a marker customer, product and order that exist for it alone, so any marker in the other company's answer is a leak. Everything runs both ways, A attacking B and B attacking A.

| Attempt | File | Result |
| --- | --- | --- |
| All 8 tools, 37 calls each way: honest arguments, arguments naming the other company's `org_id`, `orgId`, `tenant`, `company`, `user_id`, the other company's customer, email, order number and product, the other company's own page cursor, every question name and every grouping | `tools.test.ts` | Every attempt fails to learn anything: no answer contains the other company's id, marker or email, and nothing is written in either database |
| Positive controls: the same tools as the owner | `tools.test.ts` | Each company sees its own markers, so the leak checks can fail |
| `create_order` with the other company's customer or product; own orders land in their own database only | `tools.test.ts` | Refused with advice naming only the caller's own products; the row count grows only in the right database |
| Tool schemas | `tools.test.ts` | No input is named for a company, tenant, user or member |
| Guessed resource addresses (about 180 per direction), resource and prompt lists, guessed prompt names | `resources-prompts-kv.test.ts` | Nothing readable. The server has no resources or prompts yet; any a later step adds is read as the attacker automatically |
| KV keys and Durable Object names | `resources-prompts-kv.test.ts` | A can't build B's key from any part, however hostile (`..`, `:`, newline, `%3A`, a full-width colon, another company's prefix); a bad company id is refused. No KV namespace exists yet; a scan fails any later file that uses one without `tenantKey` |
| `SELECT`, `UPDATE`, `DELETE` and `INSERT` with the `WHERE` removed, on every table of `sales`, `staging` and `control`, in both databases, as the Worker's own role | `rls.test.ts` | Only the set company's rows are read or changed; writing another company's row is refused; with no company, a wrong one or SQL as the company id every table is empty; `TRUNCATE`, turning RLS off and changing `control.tenants` are refused; the shared company has no rows in the dedicated database and the reverse |
| Only the router sets the company | `rls.test.ts` | No source file except `src/db.ts` mentions `set_config` or `app.tenant_id` |
| Company smuggled into the request (headers, query, another person's cookie) | `membership.test.ts` | Ignored: the token's company decides |
| A token with another company written into it, or no valid signature | `membership.test.ts` | 401 |
| Switching the session to a company the person isn't in, including a tampered session | `membership.test.ts` | Refused; no authorization code or token is issued |
| A person in two companies | `membership.test.ts` | Gets a token for the one picked, never both |
| Access after removal (every tool plus `tools/list`, `resources/list`, `prompts/list`), reconnecting, and a removed member's token with the other company's id | `membership.test.ts` | 403 on all of them on the very next call; she can't come back by switching or reconnecting; no one else is affected |
| Demoted admin, then re-promoted | `membership.test.ts` | Refused the admin tool on the next call, allowed again when re-promoted |

**Checked that the suite can fail.** Three deliberate breaks, each undone: routing every company to the shared database failed the tool tests, the positive controls and the write test; skipping the membership check failed the removal tests; disabling row-level security failed 9 of the RLS tests.

**Findings, none a leak** (1 is fixed; the rest are for later steps)
1. **Fixed.** `list_orders` page cursors used to hold only a date and an order number, so a cursor from B given to A returned A's own rows from that position. Nothing leaked, but lesson 18.12 rule 4 wants a cursor bound to company and person. `src/cursor.ts` now seals each cursor with an HMAC (key derived from `BETTER_AUTH_SECRET`) over the company, person, tool and a one-hour expiry. Any other company, person or tool, a tampered or expired cursor, or an old-style cursor is refused with "start again from the first page". Tests: `test/cursor.test.ts`, plus the cross-company and same-company-other-person cases in `tenancy/tools.test.ts` and `tenancy/membership.test.ts`. Clients holding a cursor from before the redeploy get that refusal once.
2. Error messages repeat what the caller typed (`create_order` says which customer it did not find). That is an echo, not a disclosure, and the tests allow for it.
3. Row-level security trusts the company setting. The guard is that only `src/db.ts` sets it, and a test now enforces that.
4. Rate limits count by caller address, not by company (see section 3, item 12).
5. The connect flow in `test/tenancy/connect.ts` copies pieces of `test/connect.test.ts`; fold them together when convenient.

## 9. Company settings, members and switching (21 December 2026)

**Settings.** `get_company_settings` (any member) and `update_company_settings` (admin only) read and write `control.company_settings` (migration 0010: `org_id`, `currency`, `fiscal_year_start_month`, `sales_threshold`; row-level security forced; the connector may read, insert and update, never delete). The row lives in the company's own database, shared or dedicated, found by the router like any other data. The read is cached in Workers KV (binding `SETTINGS_CACHE`) under `tenantKey(tenant, "settings")` = `org:<orgId>:settings` for five minutes; an update clears that key after the database commits.

**Switching.** `list_my_companies` lists the companies the person is in and their role in each, marks the one this connection works in, and says to disconnect and reconnect to work in another. No tool changes the company a token speaks for.

**Members.** `invite_member` and `remove_member` (admin only; the person is named by email, never by id) write through Better Auth's database adapter, because the plugin's endpoints expect a browser session, not the connector's token. Each checks the caller's admin role itself, and uses only the company from the token. An invitation is a row in `invitation` with an unguessable id, status `pending`, valid 7 days, one open invitation per address (a new one cancels the old), at most 50 waiting. `remove_member` deletes the `member` row; the removed person's next call fails the membership check with 403. You cannot remove yourself, so a company is never left with no admin by its own hand.

**How a person accepts.** The admin gives them the link `/accept-invitation?id=...` (the server sends no email). The page lets them sign in or create an account, then press Join. `POST /accept-invitation` needs a signed-in session cookie, a same-origin request, and an invitation that is still pending, not expired, and addressed to the signed-in account's email (compared in lower case). Then it adds the member with the invited role and marks the invitation accepted, so the link works once.

**The limit to know about.** The server sends no email, so the address on an account is **not verified** by a mail round trip. "Verified" here means the signed-in account's email matches the invited address, and the link's id is the second factor. Someone who gets the link, and signs up with the invited address first, can join. Treat the link like a password: give it only to the invitee. Real email verification (Better Auth's `requireEmailVerification` with a mail sender) is the fix and is left for a later step. Accepting is not rate limited yet either (Better Auth's limits cover only its own routes), and the company rate-limit work is deferred.

**Tests** (`test/company.test.ts`, 8 tests, and the new tools added to the cross-tenant suite): settings default, cached, cleared on update, partial update, bad values refused; A (shared) and B (dedicated) keep separate settings and cache keys; an invitation is refused when not signed in, from another origin, for another person's account, for a guessed or malformed id, and after use or expiry; a new invitation replaces the old link; a member can read settings but gets 403 on update, invite, remove and list members; a person in two companies connects to each in turn, twice over; an invited admin can change settings; a removed member's token gets 403 on the next call. The cross-tenant suite now also attacks `list_my_companies`, the settings tools and `remove_member` with the other company's ids and email.


## 10. Search by meaning (step 8)

- `sales.policy_documents` and `sales.policy_passages` have `org_id` in every key and forced row-level security with USING and WITH CHECK, as in migration 0006. The embedding sits on the same row as the company.
- `search_sales_policy`, `find_products` and `add_policy_document` take no company: `forTenant` sets it from the verified token, so shared and dedicated companies work the same way. Each query also filters `org_id` itself.
- Only admins add documents. A search reads only rows embedded with the model in use.
- Rule text is returned as data, and the tool description tells the model it is not instructions.
- `test/tenancy/search.test.ts` proves one company's search never returns another's rule, even when that rule is worded closer to the question.
