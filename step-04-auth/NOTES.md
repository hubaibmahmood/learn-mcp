# Step 04 notes

Live server: https://learn-mcp-step-04.hubaib.workers.dev/mcp

Run everything from inside `step-04-auth/`.

## Setup
1. Create this step's own KV namespace and put its id in `cloudflare.config.ts` (the step 03 one must not be reused): `npx cf kv namespaces create --title learn-mcp-step-04-notes`
2. `npm install`
3. `npm run typecheck && npm test`
4. Apply the auth tables: `npx cf d1 migrations apply 620d207e-9b85-4018-8434-a431495c5b9e --local` first, then the same command without `--local` for the real database.
5. Set the secret in your own terminal (paste a value from `openssl rand -base64 32` at the prompt): `npx cf workers secrets update BETTER_AUTH_SECRET --type secret_text`
6. `npm run deploy`, then refresh the connector in the client and start a new chat.

If something fails: a "database schema mismatch" or a 500 on `/login` means the remote migration or the secret is missing.

## Log

Defense video url: https://youtu.be/l44Hc5B6akg

What I learned: I learned how better auth is handling auth, how the auth flow is actually working and how tool calls work end-to-end

What was hard and how I got past it: Understanding the built-in functionality of better auth got me confused a bit in some places but I eventually got a gist of it by going back and forth to every step and of course with the help of claude.

What I will learn next: Integrate sign in with your company (SSO) and implement it in the server.
