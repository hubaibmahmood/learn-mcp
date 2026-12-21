Live server: https://learn-mcp-step-07.hubaib.workers.dev/mcp

## How to run it, step by step

Run every command from inside `step-07-multi-tenancy/`. The Worker you deploy reads the Neon branch `step-07` (through the
`HYPERDRIVE` config) and, for a dedicated company, the `enterprise` database on the same branch (through
`HYPERDRIVE_ENTERPRISE`). `npm run dev` reads your dev branch.

**One-time setup**

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` (git-ignored). Set `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) and
   `DATABASE_URL` (the dev branch connection string; only `npm run dev` uses it).
3. Copy `.db.env.example` to `.db.env` (git-ignored). `MIGRATE_DATABASE_URL` is the **owner** string of the shared
   database you are migrating. `MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE` is the owner string of the `enterprise` database.
4. Create the sign-in database: `npx cf d1 create --name learn-mcp-step-07-auth`, put its id in `cloudflare.config.ts`, then
   apply its migrations, `--local` first (the id, not the name): `npx cf d1 migrations apply <d1-id> --local`, then
   `npx cf d1 migrations apply <d1-id>`.
5. Create the settings cache once: `npx cf kv namespaces create --title learn-mcp-step-07-settings`, and put its id in
   `cloudflare.config.ts` (binding `SETTINGS_CACHE`).
6. On Neon, branch `step-07` (child of `step-06`), create the database `enterprise`. Rename the connector role once, and give
   it a password, in the SQL editor: `ALTER ROLE stockroom_step6_app RENAME TO stockroom_step7_app;` then
   `ALTER ROLE stockroom_step7_app LOGIN PASSWORD '<a strong password>';` (migration 0007 also does the rename on a fresh branch).
7. Migrate every tenant database, dev first: `npm run db:migrate` for the shared one, then `npm run db:migrate-all` for the
   shared database and every dedicated one listed in `control.tenants`. It applies `0001` to `0010` once each.
8. Create the two Hyperdrive configs (caching off), once each: put the password in `hyperdrive.json` and
   `hyperdrive-enterprise.json` (git-ignored), run `npx cf hyperdrive create --body "$(cat <file>)"`, put the ids in
   `cloudflare.config.ts`, and delete the passwords from the files. If the role's password changes later, update both with
   `npx cf hyperdrive edit <id> --body '{"origin":{"password":"<password>"}}'`.
9. First deploy of a new Worker needs its secret: `npx cf deploy --secrets-file step07.secrets.json` (a temporary file with
   `BETTER_AUTH_SECRET`; delete it afterwards). Later deploys: `npm run deploy`, after migrating.
10. Demo data for a company: `npm run db:seed -- <company id>` with `MIGRATE_DATABASE_URL` set to the database that company
    lives in. The company id is the `orgId` that `whoami` reports.

**Every time**

- `npm run dev`, `npm test` (needs a local Postgres where you are a superuser, or `TEST_DATABASE_ADMIN_URL`; it never
  touches Neon), `npm run typecheck`.
- A new migration: add the next numbered file in `db/migrations/`, run `npm run db:migrate-all`, never edit an applied one.
- Try it in Claude and ChatGPT with the live URL above. `TRY-IT.md` has the prompts for two users in different companies.

**Putting a company on its own database (the enterprise tier)**

Seed it in `enterprise`, then register it in `neondb` as the owner:
`INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('<orgId>', 'dedicated', 'HYPERDRIVE_ENTERPRISE');`
To put it back on the shared tier: `DELETE FROM control.tenants WHERE org_id = '<orgId>';`. No tool code changes either way.

**What is in this step**

- `TENANCY.md`: the three isolation models compared, the decision, every place company data is touched, and the
  cross-tenant test results.
- A tenant module (`src/tenant.ts`) that resolves `{ orgId, userId, role, tier }` once per request from the verified token and
  the member table, plus `tenantKey`, `tenantObjectName` and `TenantEnvelope`.
- A tenant router (`src/for-tenant.ts`) and `control.tenants`: shared companies use RLS on the shared database, dedicated ones
  use their own Hyperdrive config. No tool knows the tier.
- Company tools: `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, and
  an invitation page. Page cursors are signed and bound to company, person and tool.
- `test/tenancy/`: two companies (one shared, one dedicated) attack each other through every tool and a query with no WHERE.

## Reflection

What I learnt: How one server can serve multiple companies safely without intercepting each others data. Three ways to isolate companies. How everything gets a shared tenenat context so that even a cache entry cannot cross companies.

What was hard and how I got past it: Roles belong to the whole Neon branch, not to one database, so the connector role rename and its password had to match in the SQL editor and in both Hyperdrive configs. So, I corrected the password on both config and sql editor and only then it let me create the hyperdrive successfully.

What I will learn next on my own: Sending real email verification for invitations.
