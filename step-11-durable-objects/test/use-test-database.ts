import { env } from "cloudflare:test";
import { inject } from "vitest";

// Every test file's Worker reads env.HYPERDRIVE.connectionString like production does. Here it is the run's database,
// reached as the connector role stockroom_step11_app (no BYPASSRLS), so row-level security applies to every tool.
(env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE = { connectionString: inject("connectorDatabaseUrl") };

// The enterprise company's own database, reached through its own Hyperdrive binding, as in cloudflare.config.ts.
(env as unknown as { HYPERDRIVE_ENTERPRISE: { connectionString: string } }).HYPERDRIVE_ENTERPRISE = { connectionString: inject("dedicatedConnectorUrl") };

// The test embedder: no network, no Cloudflare login, the same numbers every run.
(env as unknown as { EMBEDDINGS: string }).EMBEDDINGS = "test";

// Page cursors are signed with a key derived from BETTER_AUTH_SECRET. A real run gets it from .dev.vars; a checkout without
// one still gets a fixed test value, so the order tools can be tested without any secret on disk.
const testEnv = env as unknown as { BETTER_AUTH_SECRET?: string };
testEnv.BETTER_AUTH_SECRET ||= "test-only-secret-for-page-cursors-0123456789";
