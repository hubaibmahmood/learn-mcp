import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-18",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database: users, sessions and OAuth clients only (no business data).
			DB: bindings.d1({
				id: "c7359bce-c5de-43d8-9136-65c5993a3a8f",
				name: "learn-mcp-step-06-auth",
			}),
			// The business database (Neon Postgres, the step-06 branch), reached through Hyperdrive as the
			// connector role stockroom_step6_app. Hyperdrive keeps a pool of connections to Neon, so each request borrows
			// one instead of opening its own. The Worker holds no connection string: read env.HYPERDRIVE.connectionString.
			// `npm run dev` connects to your dev branch instead, using the DATABASE_URL in .dev.vars.
			HYPERDRIVE: bindings.hyperdrive({
				id: "4e6978048c9444a789b997bd9d96399f",
				dev: { connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres" },
			}),
			// The public address of this Worker. Better Auth builds its OAuth issuer and
			// redirect addresses from it, and the MCP resource is `${BETTER_AUTH_URL}/mcp`.
			// While you run `npm run dev` (mode "development") it is http://localhost:8787 instead.
			BETTER_AUTH_URL: bindings.text(mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-06.hubaib.workers.dev"),
			// Signs and encrypts Better Auth's cookies and keys. Never written in this file:
			// you set it with `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
