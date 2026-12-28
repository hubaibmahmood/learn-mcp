import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setTenant } from "../src/db.ts";
import { restEmbedder, testEmbedder, toVector } from "../src/embed.ts";
import { documentId, passageText, splitRules, titleOf } from "../src/passages.ts";
import { replaceDocument } from "../src/policy-store.ts";

// `npm run embed -- harbor=<company id> summit=<company id>`
// For each company: loads data/policies/<folder>/*.md as one passage per rule, and embeds its product descriptions.
// It runs on your computer with the database OWNER's connection string (from .db.env) and calls Workers AI with an API
// token. A dedicated company's rows go to its own database, the one control.tenants names.
const usage = "Usage: npm run embed -- <policy folder>=<company id> [...], for example: npm run embed -- harbor=abc123 summit=def456";
const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const targets = process.argv.slice(2).map((arg) => {
	const match = /^([a-z0-9-]+)=([A-Za-z0-9_-]{1,64})$/.exec(arg);
	return match ? { folder: match[1]!, orgId: match[2]! } : fail(usage);
});
if (targets.length === 0) fail(usage);
const sharedUrl = process.env.MIGRATE_DATABASE_URL ?? fail("MIGRATE_DATABASE_URL is not set. See .db.env.example.");
const account = process.env.WORKERS_AI_ACCOUNT_ID;
const token = process.env.WORKERS_AI_API_TOKEN;
const embedder = process.env.EMBEDDINGS === "test" ? testEmbedder : account && token ? restEmbedder(account, token) : fail("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.env.");

async function connected<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", (error) => console.error("database connection error:", error.message));
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

/** Runs `work` in one transaction for one company: row-level security is forced on the owner too. */
async function asCompany<T>(client: pg.Client, orgId: string, work: () => Promise<T>): Promise<T> {
	await client.query("BEGIN");
	try {
		await setTenant(client, orgId);
		const result = await work();
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
}

async function databaseUrlFor(orgId: string): Promise<string> {
	const rows = await connected(sharedUrl, async (client) => (await client.query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM control.tenants WHERE org_id = $1", [orgId])).rows);
	const row = rows[0];
	if (!row || row.tier === "shared") return sharedUrl;
	return process.env[`MIGRATE_DATABASE_URL_${row.database_binding}`] ?? fail(`MIGRATE_DATABASE_URL_${row.database_binding} is not set, so company ${orgId} can't be loaded.`);
}

for (const { folder, orgId } of targets) {
	const dir = fileURLToPath(new URL(`../data/policies/${folder}/`, import.meta.url).href);
	const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
	await connected(await databaseUrlFor(orgId), async (client) => {
		for (const file of files) {
			const text = await readFile(`${dir}${file}`, "utf8");
			const title = titleOf(text, file.replace(/\.md$/, ""));
			const passages = splitRules(text);
			const vectors = await embedder.embed(passages.map((p) => passageText(title, p)));
			await asCompany(client, orgId, () => replaceDocument(client, { orgId, documentId: documentId(title), title, updatedBy: "npm run embed", passages, vectors, model: embedder.model }));
			console.log(`${folder}: ${title}, ${passages.length} rules loaded`);
		}
		const products = await asCompany(client, orgId, async () =>
			(await client.query<{ product_id: number; name: string; description: string }>("SELECT product_id, name, description FROM sales.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id", [orgId])).rows,
		);
		const vectors = await embedder.embed(products.map((p) => `${p.name}: ${p.description}`));
		await asCompany(client, orgId, async () => {
			for (const [i, p] of products.entries()) {
				await client.query("UPDATE sales.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [orgId, p.product_id, toVector(vectors[i]!), embedder.model]);
			}
		});
		console.log(`${folder}: ${products.length} product descriptions embedded`);
	});
}
