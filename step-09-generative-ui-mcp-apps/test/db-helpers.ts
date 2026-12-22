import { inject } from "vitest";
import pg from "pg";
import { copyDemoSales } from "../db/copy-demo.ts";
import { testEmbedder, toVector } from "../src/embed.ts";

// A SUPERUSER connection to the run's database, for arranging data and for checking what is really stored. A superuser skips
// row-level security, so use it to look and to set up, never to prove isolation (test/tenant-matrix.test.ts does that).
export async function withDb<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: inject("adminDatabaseUrl") });
	client.on("error", () => {});
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

// Gives `orgId` its own copy of the demo company's sales (what `npm run db:seed` does).
export const seedCompany = (orgId: string) => withDb((client) => seed(client, orgId));

// The demo sales, plus one policy rule, so every business table holds rows for every seeded company.
async function seed(client: pg.Client, orgId: string) {
	const copied = await copyDemoSales(client, orgId);
	const [vector] = await testEmbedder.embed(["zzz placeholder"]);
	await client.query("INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'seed', 'Seed', 'test')", [orgId]);
	await client.query("INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'seed', 1, 'zzz placeholder', $2::vector, $3)", [orgId, toVector(vector!), testEmbedder.model]);
	return copied;
}

export const query = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
	withDb(async (client) => (await client.query<T>(sql, params)).rows);

// A connection to the same database as the table OWNER (row-level security forced) or as the Worker's CONNECTOR role.
export async function withRole<T>(role: "owner" | "connector", work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: inject(role === "owner" ? "ownerDatabaseUrl" : "connectorDatabaseUrl") });
	client.on("error", () => {});
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

// The same, for the DEDICATED database: a superuser connection, for arranging data and looking at what is really stored there.
export async function withDedicatedDb<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: inject("dedicatedAdminUrl") });
	client.on("error", () => {});
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}
export const seedDedicatedCompany = (orgId: string) => withDedicatedDb((client) => seed(client, orgId));
export const dedicatedQuery = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
	withDedicatedDb(async (client) => (await client.query<T>(sql, params)).rows);
