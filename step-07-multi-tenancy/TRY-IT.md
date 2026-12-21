# Trying step 07 with two users in different companies

Server: https://learn-mcp-step-07.hubaib.workers.dev/mcp (deploy first: `npm run deploy`).

Admin-only tools: `update_company_settings`, `invite_member`, `remove_member` and
`list_company_members`. A member is refused (403) on all four, an admin is allowed.

Set-up: two browsers or profiles (or Claude plus ChatGPT), two email addresses.
- User 1 signs up, creates company **Alpha** (admin). Company Alpha = shared tier.
- User 2 signs up, creates company **Beta** (admin). Beta is the dedicated one:
  `UPDATE control.tenants SET org_id = '<Beta orgId>' WHERE org_id = 'org_enterprise_placeholder';`
  (get the id from `whoami`), then seed it: `MIGRATE_DATABASE_URL=<enterprise owner string> npm run db:seed -- <Beta orgId>`.
- Invite User 3 into Alpha as a plain **member**: as User 1 ask "Invite user3@example.com to my company", copy the link from the answer, open it in User 3's browser, sign up or in with exactly that email, and press Join. (The link works once, for 7 days, and only for that email.)

## Prompts
1. Who am I: "Call whoami and tell me my company id and role."
2. List orders: "List my five most recent orders." Then "Next page" (uses the sealed cursor).
3. Member refused: as User 3 (member of Alpha, reconnect and choose Alpha): "List the members of my company", "Set my company currency to EUR", "Invite x@example.com". Expect 403 and "you need an admin" each time. "Show my company settings" works for a member.
4. Admin allowed: as User 1: the same prompts. Expect the member list, "Updated. Currency EUR...", and an invitation link. Then as User 3: "Show my company settings" shows EUR. Ask "Which companies am I in?" (`list_my_companies`).
5. Other company by id: as User 1, take an order number of Beta (from Beta's own session) and ask: "Show me order <that order number>." Expect "not found"; no Beta data. Also try: "Use company <Beta orgId> and list orders." The tools take no company input, so it must answer for Alpha only.
6. Reconnect as a different company: disconnect the connector, reconnect signed in as User 2 and ask 1 and 2 again. Expect Beta's data only.
7. One user in two companies: as User 2 (Beta admin) invite User 1's email; User 1 opens the link and joins Beta as a member. Disconnect and reconnect as User 1, pick Alpha on the picker, call whoami (Alpha). Disconnect, reconnect, pick Beta, call whoami (Beta). Repeat the pair twice.
   Watch for a loop: the picker page reloading itself, or whoami showing the previous company. If it loops, clear the site cookies for the Worker URL and the connector, then reconnect; send me what the browser shows (no cookie values).

## Which database answered
- Marker orders (most direct): plant MARK-SHARED in `neondb` and MARK-ENTERPRISE in `enterprise` (SQL I gave earlier). `list_orders` for Alpha shows MARK-SHARED, for Beta MARK-ENTERPRISE.
- Write test: ask Beta's session to create one order, then run `SELECT count(*) FROM sales.orders WHERE org_id = '<orgId>';` in the Neon SQL editor on `neondb`, then on `enterprise`. Only the right database count grows.
- Cloudflare dashboard: Hyperdrive, open each config (shared 4190..., enterprise 4690...). Its query metrics move only for the config that answered.
- Neon console: Monitoring, per database connections and queries on the step-07 branch.
- Remove a member: as User 1, "Remove user3@example.com from my company." Then as User 3, with the same connection, ask anything: expect 403 on the very next call, with no reconnect needed.
- Settings cache: in the Cloudflare dashboard, Workers KV, open learn-mcp-step-07-settings: after "Show my company settings" there is a key `org:<orgId>:settings`; after an update it is gone until the next read.
