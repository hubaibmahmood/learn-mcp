import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		// Durable Object classes this Worker exports. "sqlite" gives each object its own SQLite storage. UserState holds one
		// user's draft and write count (src/user-state.ts). It needs no binding in env: the Worker reaches its own classes
		// through `exports`, and a binding naming this Worker makes the very first deploy fail (error 10007).
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// Better Auth's own database: users, sessions and OAuth clients only (no business data).
			DB: bindings.d1({
				id: "5ff41be9-4ec9-40f2-9308-5809b3f7db0c",
				name: "learn-mcp-step-11-auth",
			}),
			// The business database (Neon Postgres, the step-11 branch), reached through Hyperdrive as the
			// connector role stockroom_step11_app. Hyperdrive keeps a pool of connections to Neon, so each request borrows
			// one instead of opening its own. The Worker holds no connection string: read env.HYPERDRIVE.connectionString.
			// `npm run dev` connects to your dev branch instead, using the DATABASE_URL in .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: "99fdb8bb2c154ff6a386bf003aa49287",
				dev: { connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// No dedicated (enterprise) database in step 11: the free plan's 10 Hyperdrive configs are used up, so a company
			// whose row in control.tenants names HYPERDRIVE_ENTERPRISE can't be served here. To add it back, create the config
			// and add a HYPERDRIVE_ENTERPRISE binding as in step 10.
			// Workers AI: src/embed.ts calls @cf/baai/bge-m3 to turn questions and policy rules into embeddings.
			AI: bindings.ai(),
			// A cache for each company's settings, under org:<orgId>:settings (src/settings.ts). Create it with
			// `npx cf kv namespaces create --title learn-mcp-step-11-settings` and paste the id.
			SETTINGS_CACHE: bindings.kv({
				id: "3652bd02b96d497cb528450818e0772d",
			}),
			// The public address of this Worker. Better Auth builds its OAuth issuer and
			// redirect addresses from it, and the MCP resource is `${BETTER_AUTH_URL}/mcp`.
			// While you run `npm run dev` (mode "development") it is http://localhost:8787 instead.
			BETTER_AUTH_URL: bindings.text(mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-11.hubaib.workers.dev"),
			// Signs and encrypts Better Auth's cookies and keys. Never written in this file:
			// you set it with `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
