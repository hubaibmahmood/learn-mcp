Live server: https://learn-mcp-step-06.hubaib.workers.dev/mcp

## How to run it, step by step

Run every command from inside `step-06-neon-production/`. "Dev" and "`step-06`" are the two Neon branches: the Worker you
deploy reads `step-06` (through Hyperdrive), and `npm run dev` reads dev.

**One-time setup**

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` (git-ignored). Set `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) and
   `DATABASE_URL` (the dev branch's connection string; only `npm run dev` uses it).
3. Copy `.db.env.example` to `.db.env` (git-ignored) and put the **owner** connection string of the branch you are
   migrating in `MIGRATE_DATABASE_URL`. You change this line each time you switch branch.
4. Create the sign-in database once: `npx cf d1 create --name learn-mcp-step-06-auth`, then put its id in
   `cloudflare.config.ts`. Apply its migrations with `--local` first, then for real:
   `npx cf d1 migrations apply <d1-id> --local`, then `npx cf d1 migrations apply <d1-id>`.
5. Migrate Neon, **dev first, then `step-06`**: set `MIGRATE_DATABASE_URL` to that branch's owner string and run
   `npm run db:migrate`. It applies `0001` to `0006` once each, so running it again is safe.
6. Give the connector role a password, once on each branch, in the Neon SQL editor:
   `ALTER ROLE stockroom_step6_app LOGIN PASSWORD '<a strong password>';`
7. Create the Hyperdrive config once: put the password in `hyperdrive.json` (git-ignored; it has the placeholder
   `PASTE-PASSWORD-HERE`), run `npx cf hyperdrive create --body "$(cat hyperdrive.json)"`, put the id it prints in
   `cloudflare.config.ts`, and delete the password from `hyperdrive.json`. Check caching is off with
   `npx cf hyperdrive get <hyperdrive-id>`.
8. Put demo data in your company on the branch the Worker reads: set `MIGRATE_DATABASE_URL` to the `step-06` owner string
   and run `npm run db:seed -- <your company id>`. Your company id is the `orgId` the `whoami` tool reports. Seeding dev
   does not show up in the deployed server.

**Every time**

- `npm run dev`: the local Worker, reading your dev branch.
- `npm test`: the tests, run against a throwaway Postgres made for the run. It needs a Postgres where you are a
  superuser (default `postgres://postgres@127.0.0.1:5432/postgres`, or set `TEST_DATABASE_ADMIN_URL`). It never touches Neon.
- `npm run typecheck`: `cf workers types` and `tsc`.
- A new migration: add the next numbered file in `db/migrations/`, run `npm run db:migrate` on dev, look, then on `step-06`.
- Deploy, **after** migrating `step-06`: `npm run deploy`. The very first deploy of a new Worker needs its secrets as well:
  `npx cf deploy --secrets-file <file>` (a temporary file with `BETTER_AUTH_SECRET`; delete it afterwards).
- Try it in Claude and ChatGPT with the live URL above: page through orders, ask for summaries, create an order.
- See the requests reach Hyperdrive in the Cloudflare dashboard: Hyperdrive, the `learn-mcp-step-06` config, its metrics.

# Step 06 notes: which check catches which bug

These are the notes for the row-level security part of step 6 (book lessons 19.8, 19.9, 19.10 and 19.12). The step's
README is not changed.

## What keeps one company's rows away from another's

1. **Every query filters by `org_id`** (`WHERE o.org_id = $1`, with the company taken from the verified token). This is
   the first guard.
2. **Row-level security** (migration `0006`) is the second guard, inside the database. Every table in `sales` and
   `staging` has `ENABLE` and `FORCE ROW LEVEL SECURITY`, and one policy for all roles with
   `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`. With no company set the setting
   is empty, so a query sees nothing and writes nothing (it fails closed).
3. **`forTenant(ctx, fn)`** (`src/for-tenant.ts`) is the only way a tool reaches the database. It opens a transaction,
   runs `set_config('app.tenant_id', $1, true)` with the company from the token, runs the tool's queries and commits.
   The `true` limits the setting to that one transaction, so a connection that Hyperdrive hands to the next caller
   carries no company.
4. **Two roles.** The owner (`neondb_owner`) runs migrations and `db:seed`, from your computer. The Worker connects as
   `stockroom_step6_app`, made in SQL (migration `0005`) with `NOBYPASSRLS`, no schema changes and no `TRUNCATE`.
   `db:seed` and `copy-demo.ts` set the company the same way, because FORCE applies the policies to the owner as well.

## What each check proves

| Check (file) | What it does | Plain meaning |
| --- | --- | --- |
| `roles.test.ts` | Reads `rolbypassrls` and the connector's rights. | The Worker's role can't skip policies or change the schema. |
| `rls.test.ts` | Reads the policies, tries no company, tries the owner, tries a connection reused after COMMIT. | The policies exist, fail closed, apply to the owner too, and the company dies with its transaction. |
| `gaps.test.ts` (lesson 19.10) | No `TRUNCATE`, no `SECURITY DEFINER` function, no non-`security_invoker` view, no materialized view; "not found" reads the same for a missing row and another company's row; nothing from a row in logs or errors. | The things row-level security does not cover. |
| `tenant-matrix.test.ts` (lesson 19.12) | Acts as company X, then Y, against **every table** and **every tool**, and compares with what the database really holds. | Nothing of the other company is reachable, and the company's own data still comes back. |
| `query-check.test.ts` | A static scan of the source for every business table read without an `org_id` filter and any database connection outside `forTenant`; and a bypass check that runs each tool query with and without row-level security and compares. | Each query keeps its own company filter, so it does not depend on row-level security to be right. |

## The three planted bugs, and who catches them

Each bug was planted on purpose, caught (or not) as written below, and removed again. The first two live in a transaction
that is rolled back, so nothing planted stays in the database.

| Planted bug | Data matrix | Static check of the queries | Bypass check |
| --- | --- | --- | --- |
| **1. A policy with `WITH CHECK (true)`** (on a copy of the orders table) | **Catches it.** The matrix reads each policy, and it can insert a row for the other company. | no (no query is wrong) | no |
| **2. A tool query outside `forTenant`** (no company set) | **Catches it.** The tool returns nothing for the company's own data, which differs from what the database holds. It failed closed: it leaked nothing, it just saw nothing. | **Catches it too.** Only `src/db.ts` may open a connection. | no |
| **3. A tool query with no `org_id` in its `WHERE`** | **Cannot catch it.** Row-level security still hides the other company's rows, so the answer is exactly right. | **Catches it.** The query never compares `org_id` with `$1`. | **Catches it.** Without row-level security the query also returns the other company's orders, so the two answers differ. |

Bug 3 is why the matrix is not enough on its own. Row-level security makes a wrong query look correct, so the query
itself needs its own check. A policy with no `WITH CHECK` at all would not leak (PostgreSQL then checks new rows with
`USING`), but the matrix still reports it, because the file should say what it means.


## Reflection:

What I learnt: How Hyperdrive not only helps in keeping a pool of connection open to neon that our workers use but also our workers no longer holds database password. Turning query caching to off so that tenant isolations is kept in place. How RLS is a safety net for mistakes that can be made by us by a small bug that can result in one company data leak to another company.

What was hard and how I got past it: Keeping track of which branch the mcp server is connecting. Changing the branch in the code for the migration and seeding is not enough anymore because we are using Hyperdrive now that has it's own config and that is what connects to the database now. We might think we be working on some branch but Hyperdrive has another branch. So, we need to be careful about that.

What I learn next on my own: What can still leak when the rows are safe.
