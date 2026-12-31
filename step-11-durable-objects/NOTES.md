# Step 11 notes: per-user state with Durable Objects

Live server: https://learn-mcp-step-11.hubaib.workers.dev/mcp

## How to set it up (once)

Run these from inside `step-11-durable-objects/`. The Durable Object needs no manual resource: the deploy creates it.

1. `npm install`
2. Neon: create the branch `step-11` as a child of `step-10`.
3. Copy `.db.env.example` to `.db.env` and fill it with the **owner** connection strings of `step-11` (the `neondb` and
   `enterprise` databases) and the Workers AI values (the same as step 10's). For `npm run dev`, put your dev branch's
   strings in `.dev.vars` in place of the placeholders.
4. `npm run db:migrate-all` (17 migrations; 0017 renames the connector role to `stockroom_step11_app`). Do this before
   the Hyperdrive commands.
5. In Neon's SQL editor on `step-11`: `ALTER ROLE stockroom_step11_app WITH LOGIN PASSWORD '...';`
6. In `hyperdrive.json` and `hyperdrive-enterprise.json` replace the host and password placeholders (the same password
   as in 5). Then:
   - `npx cf d1 create --name learn-mcp-step-11-auth`
   - `npx cf kv namespaces create --title learn-mcp-step-11-settings`
   - `npx cf hyperdrive create --body "$(cat hyperdrive.json)"`
   - `npx cf hyperdrive create --body "$(cat hyperdrive-enterprise.json)"`

   Put the four ids in `cloudflare.config.ts`, then delete the two hyperdrive files.
7. `npx cf d1 migrations apply <D1 id> --local`, then the same without `--local`.
8. First deploy (instruction 7 of the step): put `{"BETTER_AUTH_SECRET": "..."}` with a new value
   (`openssl rand -base64 32`) in `step11.secrets.json` (git-ignored), then `npm run build:widgets` and
   `npx cf deploy --secrets-file step11.secrets.json`. Later deploys are `npm run deploy`.
9. Data for your company (the new sign-in database gives new company ids): `whoami` shows the id, then
   `npm run db:seed -- <company id>` and `npm run embed -- harbor=<company id> summit=<company id>`.

Checks: `npm run typecheck`, `npm test`.


## Reflection

- What I learned: The benefits of using Durable objects even when connector apps is used by AI Agents. Widgets layout is fixed and they can't display columns dynamically

- What was hard and how I got past it: list_orders were drawing tables equal to the number of products when you ask it something like "Show my recent orders so I can see customer and product names" and it was doing it because list_orders doesn't show product names along with the customer names. It was a gap in our tool. I fixed it by asking claude to implement the change in the widget, query, order-tools basically everywhere it's needed and that fixed the gap in our tool.

- What I will learn next on my own: How to build a edit tool for drafts because currently it either adds or clear the draft. So, currently no way to remove a product from a draft with a single call. Or infact should we even create this tool.
