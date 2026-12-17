import { inject } from "vitest";
import pg from "pg";
import { copyDemoSales } from "../db/copy-demo.ts";

// A direct connection to the run's database, for arranging data and for checking what the tools return.
export async function withDb<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: inject("databaseUrl") });
	client.on("error", () => {});
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

// Gives `orgId` its own copy of the demo company's sales (what `npm run db:seed` does).
export const seedCompany = (orgId: string) => withDb((client) => copyDemoSales(client, orgId));

export const query = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
	withDb(async (client) => (await client.query<T>(sql, params)).rows);
