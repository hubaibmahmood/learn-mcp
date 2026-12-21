import pg from "pg";

// ONE database connection per tool call, closed when the call is done, and ONE company per transaction.
//
// A Worker can't keep a connection open between requests (each request may land on a different copy of the Worker),
// so we connect, work and disconnect every time. Through Hyperdrive "connect" only reaches its pool, and ending the
// client hands the connection back to the pool.
//
// WHY set_config(..., true) AND NOT SET: Hyperdrive and Neon's pooler share a few real connections between many
// callers. A plain SET (or set_config with false) lasts for the whole connection, so the next caller who borrows it
// would inherit this company. The third argument `true` limits the setting to the current transaction: it is gone the
// moment COMMIT or ROLLBACK ends it (book lesson 19.9).

/** Makes `orgId` the only company the rest of this transaction can see or write. Call it right after BEGIN. */
export async function setTenant(client: pg.Client, orgId: string): Promise<void> {
	if (typeof orgId !== "string" || orgId.length === 0) throw new Error("setTenant needs a company id");
	// The company is a bind parameter, never pasted into the SQL.
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/**
 * Opens a connection and ONE transaction for ONE company, runs `work`, commits, and closes the connection.
 * Anything that throws rolls everything back. Reads run in a READ ONLY transaction with a short time limit, so even a
 * mistake in one of our own queries can't change data or hang the request. Prefer forTenant (src/for-tenant.ts):
 * it takes the company from the verified token, so a tool can't pick the wrong one.
 */
export async function withTenantTransaction<T>(
	connectionString: string,
	orgId: string,
	work: (client: pg.Client) => Promise<T>,
	options: { write?: boolean } = {},
): Promise<T> {
	const client = new pg.Client({ connectionString, connectionTimeoutMillis: 8_000 });
	// Without a listener, a dropped connection raises an unhandled error event and crashes the request.
	client.on("error", (error) => console.error("database connection error:", error.message));
	await client.connect();
	try {
		await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
		await client.query("SET LOCAL statement_timeout = '8s'");
		await setTenant(client, orgId);
		const result = await work(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		await client.end().catch(() => {});
	}
}
