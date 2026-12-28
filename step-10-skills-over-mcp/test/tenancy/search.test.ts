import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { inject } from "vitest";
import { testEmbedder, toVector } from "../../src/embed";
import { ITERATIVE_SCAN_SQL } from "../../src/db";
import { SEARCH_PASSAGES_SQL } from "../../src/search-queries";
import { dedicatedQuery, query } from "../db-helpers";
import { setTenantForTest } from "../tenant-helper";
import { callToolAs } from "../helpers";
import { NO_POLICIES_MESSAGE } from "../../src/search-tools";
import { callTool } from "./connect";
import { buildWorld, type World } from "./world";

// SEARCH BY MEANING ACROSS COMPANIES, through the real sign-in and /mcp. Company A is on the shared database, company B on
// its own. B's rule is worded closer to the question than A's, so a search that ignored the company would return it.

let world: World;
const question = { question: "What discount can a new customer get?" };
const A_RULE = "1. A customer who is new may be offered a discount of up to 10 percent, with a manager's knowledge.";
const B_RULE = "1. What discount can a new customer get: B-SECRET 40 percent.";

beforeAll(async () => {
	world = await buildWorld();
	for (const [company, rule] of [[world.a, A_RULE], [world.b, B_RULE]] as const) {
		const added = await callTool(company.token, "add_policy_document", { title: "Discounts", text: `# Discounts\n\n${rule}` });
		expect(added.result?.structuredContent).toEqual({ document: "discounts", title: "Discounts", rules: 1, replaced: false });
	}
	// Product embeddings, as `npm run embed` would make them.
	for (const [run, orgId] of [[query, world.a.orgId], [dedicatedQuery, world.b.orgId]] as const) {
		const products = await run<{ product_id: number; name: string; description: string | null }>("SELECT product_id, name, description FROM sales.products WHERE org_id = $1", [orgId]);
		for (const p of products) {
			const [vector] = await testEmbedder.embed([`${p.name}: ${p.description ?? ""}`]);
			await run("UPDATE sales.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [orgId, p.product_id, toVector(vector!), testEmbedder.model]);
		}
	}
});

const passagesOf = (reply: Awaited<ReturnType<typeof callTool>>) => reply.result?.structuredContent.passages as { content: string; document: string; line: number }[];

describe("search_sales_policy", () => {
	it("returns each company its own rule, cited by document and line, and never the other's", async () => {
		const a = await callTool(world.a.token, "search_sales_policy", question);
		expect(passagesOf(a)).toEqual([expect.objectContaining({ content: A_RULE, document: "discounts", line: 3 })]);
		expect(a.text).not.toContain("B-SECRET");
		const b = await callTool(world.b.token, "search_sales_policy", question);
		expect(passagesOf(b).map((p) => p.content)).toEqual([B_RULE]);
	});

	it("abstains, with no passages, when nothing is close enough", async () => {
		const reply = await callTool(world.a.token, "search_sales_policy", { question: "Which holidays does the office close for?" });
		expect(reply.result.structuredContent).toMatchObject({ abstained: true, passages: [] });
		expect(reply.text).toContain("do not cover");
	});

	it("says no policies have been added, not that they don't cover it, for a company with none", async () => {
		const reply = await callToolAs({ userId: "user_empty", orgId: "org_no_policies", role: "member" }, "search_sales_policy", question);
		expect(reply.structuredContent).toEqual({ abstained: true, passages: [], message: NO_POLICIES_MESSAGE });
		expect(reply.content[0]!.text).toContain("No policy documents have been added");
	});

	it("says the policies need loading again when they were embedded with another model", async () => {
		await query("UPDATE sales.policy_passages SET embedding_model = 'older-model' WHERE org_id = $1", [world.a.orgId]);
		const reply = await callTool(world.a.token, "search_sales_policy", question);
		expect(reply.result.isError).toBe(true);
		expect(reply.text).toContain("different model");
		await query("UPDATE sales.policy_passages SET embedding_model = $2 WHERE org_id = $1", [world.a.orgId, testEmbedder.model]);
	});

	it("keeps the other company's passages unreachable in raw SQL with no WHERE, and refuses writing for them", async () => {
		const client = new pg.Client({ connectionString: inject("connectorDatabaseUrl") });
		client.on("error", () => {});
		await client.connect();
		try {
			await client.query("BEGIN");
			await setTenantForTest(client, world.a.orgId);
			const { rows } = await client.query<{ org_id: string }>("SELECT org_id FROM sales.policy_passages");
			expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([world.a.orgId]));
			await expect(
				client.query("INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'sneaky', 'x', 'x')", [world.b.orgId]),
			).rejects.toThrow(/row-level security/);
		} finally {
			await client.query("ROLLBACK").catch(() => {});
			await client.end();
		}
	});
});

describe("with the HNSW index", () => {
	it("still finds a small company's rule among hundreds of nearer rows of other companies, when the index is used", async () => {
		const [near] = await testEmbedder.embed([question.question]);
		const [mine] = await testEmbedder.embed(["returns of opened items"]);
		const client = new pg.Client({ connectionString: inject("adminDatabaseUrl") });
		client.on("error", () => {});
		await client.connect();
		try {
			await client.query("BEGIN");
			await client.query("INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by) VALUES ('org_crowd', 'd', 'd', 't'), ('org_small', 'd', 'd', 't')");
			// Every crowd row is a different vector (the question's plus its own noise), all nearer to the question than the
			// small company's rule. Identical vectors would not do: HNSW handles real, distinct embeddings.
			let seed = 1;
			const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
			const crowd = Array.from({ length: 500 }, () => toVector(near!.map((n) => (random() < 0.01 ? n + random() * 0.3 : n))));
			await client.query("INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model) SELECT 'org_crowd', 'd', t.g::int, 'crowd', t.v::vector, $2 FROM unnest($1::text[]) WITH ORDINALITY AS t(v, g)", [crowd, testEmbedder.model]);
			await client.query("INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ('org_small', 'd', 1, 'mine', $1::vector, $2)", [toVector(mine!), testEmbedder.model]);
			await client.query("SET LOCAL ROLE stockroom_step10_app");
			await setTenantForTest(client, "org_small");
			// Force the index, as the planner would choose it on a large table.
			await client.query("SET LOCAL enable_seqscan = off");
			await client.query("SET LOCAL enable_bitmapscan = off");
			await client.query("SET LOCAL enable_sort = off");
			// First without the iterative scan, to show the problem the setting solves.
			const version = (await client.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0]!.extversion;
			const iterative = Number(version.split(".")[1]) >= 8;
			const plain = await client.query(SEARCH_PASSAGES_SQL, ["org_small", toVector(near!), testEmbedder.model]);
			await client.query(ITERATIVE_SCAN_SQL);
			const { rows } = await client.query<{ content: string }>(SEARCH_PASSAGES_SQL, ["org_small", toVector(near!), testEmbedder.model]);
			// Before pgvector 0.8 there is no iterative scan, and the index comes back empty here.
			if (iterative) {
				expect(plain.rows).toEqual([]);
				expect(rows.map((r) => r.content)).toEqual(["mine"]);
			}
		} finally {
			await client.query("ROLLBACK").catch(() => {});
			await client.end();
		}
	});
});

describe("find_products", () => {
	it("finds by meaning and by name, inside the company only", async () => {
		const byMeaning = await callTool(world.a.token, "find_products", { query: "block out surrounding noise" });
		expect(byMeaning.result.structuredContent.products[0]).toMatchObject({ name: "Noise-Cancelling Headphones", matched: "meaning" });
		const byName = await callTool(world.a.token, "find_products", { query: "-ONLY Widget" });
		expect(byName.result.structuredContent.products[0]).toMatchObject({ name: "A-ONLY Widget", matched: "name" });
		expect(byName.text).not.toContain("B-ONLY");
	});
});

describe("add_policy_document", () => {
	it("replaces the previous version of that document, and only for that company", async () => {
		const again = await callTool(world.a.token, "add_policy_document", { title: "Discounts", text: "1. The new version.\n2. Second rule." });
		expect(again.result.structuredContent).toMatchObject({ rules: 2, replaced: true });
		const rows = await query<{ content: string }>("SELECT content FROM sales.policy_passages WHERE org_id = $1 AND document_id = 'discounts' ORDER BY line", [world.a.orgId]);
		expect(rows.map((r) => r.content)).toEqual(["1. The new version.", "2. Second rule."]);
		expect((await dedicatedQuery("SELECT content FROM sales.policy_passages WHERE org_id = $1 AND document_id = 'discounts'", [world.b.orgId])).map((r) => r.content)).toEqual([B_RULE]);
	});

	it("gives a clear error for a member, and for a document that is too large or has no rules", async () => {
		const tooLarge = await callTool(world.a.token, "add_policy_document", { title: "Big", text: `1. ${"x".repeat(41_000)}` });
		expect(tooLarge.result.isError).toBe(true);
		expect(tooLarge.text).toContain("too large");
		const none = await callTool(world.a.token, "add_policy_document", { title: "Prose", text: "no numbers here" });
		expect(none.text).toContain("No rules found");
		await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(world.a.person.userId, world.a.orgId).run();
		const refused = await callTool(world.a.token, "add_policy_document", { title: "Discounts", text: "1. Sneaky." });
		expect(refused.result.isError).toBe(true);
		expect(refused.text).toContain("403 Forbidden");
	});
});
