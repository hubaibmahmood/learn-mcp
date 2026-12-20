import { env } from "cloudflare:workers";
import type pg from "pg";
import { getCaller, type Caller, type ToolContext } from "./caller";
import { withTenantTransaction } from "./db";

/**
 * The ONLY way a tool talks to the sales database.
 *
 * It takes the company from the verified token (the caller is built from it in index.ts), opens a transaction, sets
 * that company for the transaction with set_config('app.tenant_id', $1, true), runs the tool's queries on `client`, and
 * commits. Row-level security (migration 0006) then shows those queries only that company's rows, and refuses any row
 * written for another company, even if a query forgets its WHERE org_id.
 *
 * A tool never passes a company in: there is no parameter for it. By default the transaction is READ ONLY; a tool that
 * must change data asks for { write: true }, and everything it does lands together or not at all.
 */
export function forTenant<T>(ctx: ToolContext, work: (client: pg.Client, caller: Caller) => Promise<T>, options: { write?: boolean } = {}): Promise<T> {
	const caller = getCaller(ctx);
	return withTenantTransaction(env.HYPERDRIVE.connectionString, caller.orgId, (client) => work(client, caller), options);
}
