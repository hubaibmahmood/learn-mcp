import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-09",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database: users, sessions and OAuth clients only (no business data).
			DB: bindings.d1({
				id: "dc2784d8-ed26-4029-adb6-7d0788a6e070",
				name: "learn-mcp-step-09-auth",
			}),
			// The business database (Neon Postgres, the step-09 branch), reached through Hyperdrive as the
			// connector role stockroom_step9_app. Hyperdrive keeps a pool of connections to Neon, so each request borrows
			// one instead of opening its own. The Worker holds no connection string: read env.HYPERDRIVE.connectionString.
			// `npm run dev` connects to your dev branch instead, using the DATABASE_URL in .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: "2596a58f123f4532a4cd59ab185e8f47",
				dev: { connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// An ENTERPRISE company's own Neon database, reached through its own Hyperdrive config (caching off). The router in
			// src/for-tenant.ts uses it only for a company whose row in control.tenants names this binding. Add one binding per
			// dedicated company, always named HYPERDRIVE_<NAME>. `npm run dev` uses DATABASE_URL_ENTERPRISE from .dev.vars.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "7f213028328b457bbebe4d660bd875fb",
				dev: { connectionString: process.env.DATABASE_URL_ENTERPRISE ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// Workers AI: src/embed.ts calls @cf/baai/bge-m3 to turn questions and policy rules into embeddings.
			AI: bindings.ai(),
			// A cache for each company's settings, under org:<orgId>:settings (src/settings.ts). Create it with
			// `npx cf kv namespaces create --title learn-mcp-step-09-settings` and paste the id.
			SETTINGS_CACHE: bindings.kv({
				id: "4783766472e94a97a7d937f49541d2fc",
			}),
			// The public address of this Worker. Better Auth builds its OAuth issuer and
			// redirect addresses from it, and the MCP resource is `${BETTER_AUTH_URL}/mcp`.
			// While you run `npm run dev` (mode "development") it is http://localhost:8787 instead.
			BETTER_AUTH_URL: bindings.text(mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-09.hubaib.workers.dev"),
			// Signs and encrypts Better Auth's cookies and keys. Never written in this file:
			// you set it with `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
