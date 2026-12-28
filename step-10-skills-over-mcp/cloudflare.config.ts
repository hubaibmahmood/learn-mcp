import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database: users, sessions and OAuth clients only (no business data).
			DB: bindings.d1({
				id: "96eaa129-8cd8-4100-b095-4ba23ccac3c7",
				name: "learn-mcp-step-10-auth",
			}),
			// The business database (Neon Postgres, the step-10 branch), reached through Hyperdrive as the
			// connector role stockroom_step10_app. Hyperdrive keeps a pool of connections to Neon, so each request borrows
			// one instead of opening its own. The Worker holds no connection string: read env.HYPERDRIVE.connectionString.
			// `npm run dev` connects to your dev branch instead, using the DATABASE_URL in .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: "2270cabc6a6e4d3f8596d0422bd8c829",
				dev: { connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// An ENTERPRISE company's own Neon database, reached through its own Hyperdrive config (caching off). The router in
			// src/for-tenant.ts uses it only for a company whose row in control.tenants names this binding. Add one binding per
			// dedicated company, always named HYPERDRIVE_<NAME>. `npm run dev` uses DATABASE_URL_ENTERPRISE from .dev.vars.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "d0af4e9dc57f4137b49ac10573673bfc",
				dev: { connectionString: process.env.DATABASE_URL_ENTERPRISE ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// Workers AI: src/embed.ts calls @cf/baai/bge-m3 to turn questions and policy rules into embeddings.
			AI: bindings.ai(),
			// A cache for each company's settings, under org:<orgId>:settings (src/settings.ts). Create it with
			// `npx cf kv namespaces create --title learn-mcp-step-10-settings` and paste the id.
			SETTINGS_CACHE: bindings.kv({
				id: "d7cc8f21a7d642c88dda3b49c3368461",
			}),
			// The public address of this Worker. Better Auth builds its OAuth issuer and
			// redirect addresses from it, and the MCP resource is `${BETTER_AUTH_URL}/mcp`.
			// While you run `npm run dev` (mode "development") it is http://localhost:8787 instead.
			BETTER_AUTH_URL: bindings.text(mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-10.hubaib.workers.dev"),
			// Signs and encrypts Better Auth's cookies and keys. Never written in this file:
			// you set it with `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
