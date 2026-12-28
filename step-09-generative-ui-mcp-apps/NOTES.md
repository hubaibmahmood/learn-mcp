# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.hubaib.workers.dev/mcp

## Setup

Everything below is done once, from inside `step-09-generative-ui-mcp-apps/` (the commands read its `package.json`).
Steps 2 to 8 need a browser and your own accounts, so they are yours to do; the order matters.

Before you start: Node 24 (`node --version`), a Cloudflare account that `npx cf auth whoami` recognizes (if not,
`npx cf auth login`), and the step 8 Neon project with its `step-08` branch.

1. **Install the code's dependencies.** `npm install`. This step adds React, `@modelcontextprotocol/ext-apps` and two Vite
   plugins, so a `node_modules` from step 8 is not enough: without them `npm run deploy` stops with
   `Cannot find package '@vitejs/plugin-react'`.
2. **Neon branch.** In the Neon console create the branch `step-09` as a child of `step-08` (and a `dev` child of it if you
   want to run the server locally). The branch brings step 8's data, embeddings and the `enterprise` database with it.
3. **Local files** (both git-ignored; copy each from its `.example`):
   - `.dev.vars`: a new `BETTER_AUTH_SECRET` (`openssl rand -base64 32`) and the `dev` branch's `DATABASE_URL` and
     `DATABASE_URL_ENTERPRISE`.
   - `.db.env`: the **owner** connection strings of `step-09` for the shared database
     (`MIGRATE_DATABASE_URL`) and the `enterprise` database (`MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE`), plus
     `WORKERS_AI_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` (needed only to re-run `npm run embed`).
4. **Neon migrations.** `npm run db:migrate-all` applies all 14 migrations to the shared and the enterprise database.
   Migration 0014 renames the connector role to `stockroom_step9_app`. Applied migrations must never be edited (the runner
   checks their checksums), so a change is always a new numbered file.
5. **Give the role a login.** In Neon's SQL editor on `step-09`, run once:
   `ALTER ROLE stockroom_step9_app WITH LOGIN PASSWORD '<a new strong password>'`. Roles belong to the whole Neon
   branch, so the one password covers both databases. The role is created without a login, and Hyperdrive can't connect
   until it has one.
6. **Cloudflare resources.** Create each, then put its id in `cloudflare.config.ts` (it holds placeholders until you do):
   - D1 for sign-in data: `npx cf d1 create --name learn-mcp-step-09-auth`
   - KV for the settings cache: `npx cf kv namespaces create --title learn-mcp-step-09-settings`
   - Two Hyperdrive configs with query caching off. Fill in the Neon host of `step-09` and the role's password in
     `hyperdrive.json` (database `neondb`) and `hyperdrive-enterprise.json` (database `enterprise`), then run
     `npx cf hyperdrive create --body "$(cat hyperdrive.json)"` and the same with `hyperdrive-enterprise.json` in your own
     terminal, because the files hold a password. Delete both files afterwards.
7. **D1 migrations** (they take the database id, not its name; `--local` first):
   `npx cf d1 migrations apply <D1 id> --local`, then the same without `--local`.
8. **First deploy.** A new Worker needs its secret in the same command, because `cf workers secrets update` fails until the
   Worker exists. Put `{ "BETTER_AUTH_SECRET": "<a different value from .dev.vars>" }` in `step09.secrets.json`
   (git-ignored), then `npm run build:widgets` and `npx cf deploy --secrets-file step09.secrets.json`. Every later
   deploy is `npm run deploy`. Never run `cf deploy` alone: it skips the widget build and would publish a missing or stale
   `widgets/dist/app.html`.
9. **Data.** The branch already holds step 8's data. For a brand-new company: `whoami` shows its id, then
   `npm run db:seed -- <company id>` and `npm run embed -- harbor=<company id> summit=<company id>`. A dedicated company
   needs its row in `control.tenants`, and `MIGRATE_DATABASE_URL` pointed at its own database for the seed.
10. **Check it is live.** `curl -i https://learn-mcp-step-09.hubaib.workers.dev/mcp` must answer `401` with a
    `WWW-Authenticate` header (sign-in is required). Then connect it in the next step.
11. **Connect the clients.** In Claude, disconnect and reconnect the connector, sign in, choose the company, and start a
    NEW chat so it sees the new tool (`open_order_form`) and the screens. In ChatGPT, refresh the connector's tools.
    Clients cache a server's tool list and its `ui://` pages, so after any later deploy that changes them, reconnect again.

Checks to run any time: `npm run typecheck` (the Worker and the widgets) and `npm test` (243 tests; it builds the widgets
first and needs a local Postgres with pgvector, which the test setup uses to make its own throwaway database).

If something fails:
- `ERR_MODULE_NOT_FOUND` or `UNRESOLVED_IMPORT` in `vite.widgets.config.ts`: run `npm install`.
- `Could not find module widgets/dist/app.html`: run `npm run build:widgets` (`npm run deploy`, `dev`, `build` and `test` do).
- Hyperdrive or database errors after the first deploy: the role has no login or password yet (step 5), or the Hyperdrive
  config holds an old password (`npx cf hyperdrive edit`).
- A compatibility-date error from the tests or `cf dev`: `compatibilityDate` stays at the newest date the installed
  workerd accepts (2026-12-21 here).
- The model shows no screen: reconnect the connector and start a new chat (step 11).

## Tenant isolation

- A widget never sends a company or user id. Its tool calls go back through the host to `/mcp` with the user's own token,
  so each one passes the same sign-in check, the same role check and the same row-level security as a call the model makes.
  Hiding a tool from the model would not protect it, so no tool relies on that.
- The widget page is static and identical for every company. It holds no data: the data arrives in the tool result, which the
  server built for the signed-in company only. A test reads each page as two different companies and gets the same text.
- `open_order_form` is in the cross-tenant suite (`test/tenancy/tools.test.ts`): with the other company's id in its
  arguments, it still returns only the caller's own customers and products. `test/widgets.test.ts` also shows a company
  with no rows sees none of anyone else's.
- The widget shows customer names and product names as plain text through React, never as HTML.



## Reflection

- What I learned: How to display data beautifully in the form of charts instead of just raw text. And how it is actually done with the help of widgets, that are basically a page the server hands over as a ui:// resource and is shown in the chat in a sandbox

- What was hard, and how I got past it: That cf deploy command skips widget building. So, I build the widgets first then did cf deploy. On the contrary, it can done in one step that is by using npm run deploy.

- What I will learn next on my own: How to test a widget in a browser without redeploying.
