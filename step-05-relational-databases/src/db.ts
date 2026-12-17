import pg from "pg";

// ONE database connection per request, closed when the request is done.
//
// A Worker can't keep a connection open between requests (each request may land on a different
// copy of the Worker), so we connect, work and disconnect every time. That is slow-ish, which is
// what Hyperdrive fixes in step 6; the code below doesn't change then, only where the string comes from.
//
// Everything a tool runs goes inside a READ ONLY transaction with a short time limit, so even a
// mistake in one of our own queries can't change data or hang the request.
export async function withReadOnlyDb<T>(connectionString: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString, connectionTimeoutMillis: 8_000 });
	// Without a listener, a dropped connection raises an unhandled error event and crashes the request.
	client.on("error", (error) => console.error("database connection error:", error.message));
	await client.connect();
	try {
		await client.query("BEGIN READ ONLY");
		await client.query("SET LOCAL statement_timeout = '8s'");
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
