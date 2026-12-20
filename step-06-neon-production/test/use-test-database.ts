import { env } from "cloudflare:test";
import { inject } from "vitest";

// Every test file's Worker reads env.HYPERDRIVE.connectionString like production does. Here it is the run's database,
// reached as the connector role stockroom_step6_app (no BYPASSRLS), so row-level security applies to every tool.
(env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE = { connectionString: inject("connectorDatabaseUrl") };
