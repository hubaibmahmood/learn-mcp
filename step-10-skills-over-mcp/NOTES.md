# Step 10 notes: Skills over MCP

Live server: https://learn-mcp-step-10.hubaib.workers.dev/mcp



Defence video: https://youtu.be/j1GxiVTUyMs

## What I built and how to run it

The step 9 server now serves two skills through the Skills over MCP extension (`io.modelcontextprotocol/skills`):

- `monthly-sales-review`: the same skill for every company. It lives in `skills/monthly-sales-review/` (a `SKILL.md` and a
  checklist file) and tells the model which sales tools to call, in which order, which screens to use and how to write
  the summary. It holds no company data.
- `company-playbook`: built on every request for the caller's own company from `control.company_playbook` in Neon
  (sales targets, product terms, sign-off steps). The text an admin wrote is shown as quoted data under fixed headings,
  never as instructions.
- `update_company_playbook`: admin-only tool that saves those three texts (600, 1500 and 1500 characters at most;
  control and invisible characters are refused). A member gets a 403.

The MCP SDK's `@modelcontextprotocol/server/ext/skills` serves `skills/list`, `skills/get` and the `skill://` files, and
builds each file's size and sha256 digest. My code (`src/skills.ts`, `src/playbook.ts`) decides which skills a caller sees
and the cache scope. Everything is `cacheScope: "private"` with `ttlMs: 0`.

Set up once, from inside `step-10-skills-over-mcp/`:

1. `npm install`
2. Neon: create the branch `step-10` as a child of `step-09` (and a `dev` child if you want one).
3. Copy `.dev.vars.example` to `.dev.vars` and `.db.env.example` to `.db.env` (both git-ignored). `.dev.vars` needs a new
   `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) and the dev branch's `DATABASE_URL` strings. `.db.env` needs the
   **owner** connection strings of `step-10` (shared and `enterprise` databases) and the Workers AI values.
4. `npm run db:migrate-all` applies all 16 Neon migrations, including 0015 (renames the connector role to
   `stockroom_step10_app`) and 0016 (the playbook table).
5. In Neon's SQL editor on `step-10`: `ALTER ROLE stockroom_step10_app WITH LOGIN PASSWORD '...'`. The role is created
   without a login, and Hyperdrive can't connect until it has one.
6. Create the Cloudflare resources and put their ids in `cloudflare.config.ts`:
   `npx cf d1 create --name learn-mcp-step-10-auth`, `npx cf kv namespaces create --title learn-mcp-step-10-settings`,
   and two Hyperdrive configs (`hyperdrive.json` and `hyperdrive-enterprise.json`, caching off, password filled in by
   hand): `npx cf hyperdrive create --body "$(cat hyperdrive.json)"`. Delete both files afterwards.
7. D1 migrations with the database id, `--local` first: `npx cf d1 migrations apply <D1 id> --local`, then again
   without `--local`.
8. First deploy of a new Worker needs its secret in the same command: put `BETTER_AUTH_SECRET` in
   `step10.secrets.json` (git-ignored), then `npm run build:widgets` and
   `npx cf deploy --secrets-file step10.secrets.json`. Later deploys are just `npm run deploy`.
9. Data for a company: `whoami` shows its id, then `npm run db:seed -- <company id>` and
   `npm run embed -- harbor=<company id> summit=<company id>` (a dedicated company needs its row in `control.tenants`,
   and `MIGRATE_DATABASE_URL` pointed at its own database for the seed).
10. In Claude, disconnect and reconnect the connector, then start a new chat so it sees the new tools.

Checks: `npm run typecheck`, `npm test` (258 tests), `npm run eval:retrieval`.

## Tenant isolation

- The shared skill holds no company's data, and its steps name only this server's tools. A test checks that every tool it
  lists is registered.
- The company comes from the verified token (the step 7 tenant context), never from an argument. `company_playbook` has
  `org_id` as its key and forced row-level security with `USING` and `WITH CHECK`.
- `test/tenancy/skills.test.ts` has one shared-tier and one dedicated-tier company write playbooks. Neither sees the
  other's through `skills/list`, `skills/get`, `resources/read` or `resources/list`, even with the other company's id in a
  header, the query string or the cursor. Each company reading its own playbook is the positive control.
- Skills results carry `cacheScope: "private"`, so no shared cache can hand one company's skill to another.
- Editing a playbook changes the skill's digest, so the client asks for approval again (tested).



## Reflection

- What I learned: How a skill differs from a tool and how can multiple companies access the same skill but with their own context.

- What was hard and how I got past it: The Postgres role the Worker connects as, was created without login rights, so Hyperdrive couldn't connect. I gave it LOGIN PASSWORD in Neon's SQL editor, and only then did it work.

- What I will learn next on my own: How and If different companies can have different skills served by the same MCP server.
