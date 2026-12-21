import { env } from "cloudflare:workers";
import type pg from "pg";
import { getTenant, tierSchema, type Placement, type Tenant, type ToolContext } from "./tenant";
import { withTenantTransaction } from "./db";

/**
 * THE TENANT ROUTER, and the ONLY way a tool talks to the sales database.
 *
 * It takes the company from the tenant context (built in index.ts from the verified token), picks the company's
 * database, opens a transaction there, sets the company for that transaction with set_config('app.tenant_id', $1, true),
 * runs the tool's queries on `client`, and commits. Row-level security (migration 0006) then shows those queries only
 * that company's rows, and refuses any row written for another company, even if a query forgets its WHERE org_id.
 *
 *   * a SHARED company uses the shared Hyperdrive config (the HYPERDRIVE binding), with the company set per transaction;
 *   * a DEDICATED company uses its own Hyperdrive config (a HYPERDRIVE_<NAME> binding) that points at its own Neon
 *     database. The company is set the same way, so the same policies protect the data there too.
 *
 * A tool never knows which of the two it got: it only ever sees `client`. And a tool never passes a company in: there
 * is no parameter for it. By default the transaction is READ ONLY; a tool that must change data asks for
 * { write: true }, and everything it does lands together or not at all.
 */
export function forTenant<T>(ctx: ToolContext, work: (client: pg.Client, tenant: Tenant) => Promise<T>, options: { write?: boolean } = {}): Promise<T> {
	const tenant = getTenant(ctx);
	return withTenantTransaction(connectionStringFor(tenant), tenant.orgId, (client) => work(client, tenant), options);
}

/** Thrown when a company can't be routed to a database. The message is safe to log: it holds no connection string. */
export class TenantRoutingError extends Error {
	override name = "TenantRoutingError";
}

// A dedicated company's binding must look like HYPERDRIVE_<NAME>. Without this check, a bad row in control.tenants could
// point the router at any other binding of the Worker (the sign-in database, a secret) and read it as a connection string.
const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]+$/;

/**
 * The connection string for a company's database. It fails closed: a dedicated company whose binding is missing or
 * malformed gets an error, never the shared database.
 */
export function connectionStringFor(tenant: Pick<Tenant, "tier" | "databaseBinding">, bindings: Record<string, unknown> = env as unknown as Record<string, unknown>): string {
	if (tenant.tier === "shared") return hyperdrive(bindings, "HYPERDRIVE");
	const name = tenant.databaseBinding;
	if (!name || !DEDICATED_BINDING.test(name)) throw new TenantRoutingError("a dedicated company has no valid database binding");
	return hyperdrive(bindings, name);
}

function hyperdrive(bindings: Record<string, unknown>, name: string): string {
	const binding = bindings[name] as { connectionString?: unknown } | undefined;
	if (!binding || typeof binding.connectionString !== "string" || binding.connectionString === "") {
		throw new TenantRoutingError(`the Hyperdrive binding ${name} is missing from this Worker`);
	}
	return binding.connectionString;
}

/**
 * Where a company's data lives. A company with no row in control.tenants is shared. The lookup runs in the shared
 * database and sets the company for its transaction like any other query, so it can only see the company's own row.
 * If it fails, it throws, and the request is refused: we never guess a placement.
 */
export async function lookupPlacement(orgId: string): Promise<Placement> {
	const rows = await withTenantTransaction(env.HYPERDRIVE.connectionString, orgId, async (client) => {
		const result = await client.query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM control.tenants WHERE org_id = $1", [orgId]);
		return result.rows;
	});
	const row = rows[0];
	if (!row) return { tier: "shared", databaseBinding: null };
	if (tierSchema.parse(row.tier) === "shared") return { tier: "shared", databaseBinding: null };
	if (!row.database_binding) throw new TenantRoutingError("a dedicated company has no database binding");
	return { tier: "dedicated", databaseBinding: row.database_binding };
}
