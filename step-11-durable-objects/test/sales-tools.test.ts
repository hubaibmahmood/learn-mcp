import { beforeAll, describe, expect, it } from "vitest";
import type { Caller } from "./helpers";
import { QUESTION_NAMES } from "../src/queries";
import { query, seedCompany, withDb } from "./db-helpers";
import { callToolAs, rpcAs } from "./helpers";

// The three sales tools, called through the MCP handler as made-up signed-in people, against a real Postgres.
// org_demo has the demo data, org_double has a copy where every quantity is doubled, org_empty has nothing.
const demo: Caller = { userId: "user_demo", orgId: "org_demo", role: "member" };
const double: Caller = { userId: "user_double", orgId: "org_double", role: "member" };
const empty: Caller = { userId: "user_empty", orgId: "org_empty", role: "member" };

let demoRevenue: number;

beforeAll(async () => {
	await seedCompany("org_double");
	await withDb((client) => client.query("UPDATE sales.order_items SET quantity = quantity * 2 WHERE org_id = 'org_double'"));
	const [row] = await query<{ total: number }>("SELECT sum(quantity * unit_price)::float8 AS total FROM sales.order_items WHERE org_id = 'org_demo'");
	demoRevenue = row!.total;
});

const sum = (rows: Record<string, unknown>[], key: string) => rows.reduce((total, r) => total + Number(r[key]), 0);

describe("tool list", () => {
	it("offers the sales tools and no longer any notes tools", async () => {
		const { result } = await rpcAs(demo, "tools/list", {});
		const names = result.tools.map((t: { name: string }) => t.name).sort();
		expect(names).toEqual(["add_policy_document", "add_to_draft", "answer_business_question", "clear_draft", "compare_designs", "create_order", "describe_schema", "find_products", "get_company_settings", "get_sales_summary", "invite_member", "list_company_members", "list_my_companies", "list_orders", "open_order_form", "remove_member", "search_sales_policy", "submit_draft", "update_company_playbook", "update_company_settings", "view_draft", "whoami"]);
		for (const tool of result.tools.filter((t: { name: string }) => ["answer_business_question", "compare_designs", "describe_schema"].includes(t.name))) {
			expect(tool.annotations.readOnlyHint).toBe(true);
			// No tool takes a company, a user or SQL as input.
			expect(Object.keys(tool.inputSchema.properties)).not.toEqual(expect.arrayContaining(["orgId"]));
			expect(JSON.stringify(tool.inputSchema)).not.toMatch(/orgId|org_id|userId|"sql"/);
		}
	});
});

describe("describe_schema", () => {
	it("lists the business tables with composite keys that start with org_id", async () => {
		const result = await callToolAs(demo, "describe_schema", {});
		expect(result.isError).toBeUndefined();
		const tables = result.structuredContent.tables as { name: string; primaryKey: string[]; foreignKeys: { columns: string[]; references: string }[] }[];
		expect(tables.map((t) => t.name).sort()).toEqual(["categories", "customers", "order_items", "orders", "policy_documents", "policy_passages", "products"]);
		for (const t of tables) expect(t.primaryKey[0]).toBe("org_id");
		const items = tables.find((t) => t.name === "order_items")!;
		expect(items.foreignKeys).toContainEqual({ columns: ["org_id", "order_id"], references: "sales.orders" });
	});

	it("describes the staging schema too, and rejects any other name", async () => {
		const staging = await callToolAs(demo, "describe_schema", { schema: "staging" });
		expect((staging.structuredContent.tables as { name: string }[]).map((t) => t.name)).toContain("flat_sales");
		const bad = await callToolAs(demo, "describe_schema", { schema: "public" });
		expect(bad.isError).toBe(true);
	});
});

describe("answer_business_question", () => {
	it("answers every one of the ten questions with rows for the demo company", async () => {
		expect(QUESTION_NAMES).toHaveLength(10);
		for (const question of QUESTION_NAMES) {
			const result = await callToolAs(demo, "answer_business_question", { question });
			expect(result.isError, question).toBeUndefined();
			const rows = result.structuredContent.rows as unknown[];
			// Every question has an answer on the demo data except the "never ordered" one, which is empty on purpose.
			if (question !== "products_never_ordered") expect(rows.length, question).toBeGreaterThan(0);
		}
	});

	it("monthly revenue adds up to the total in the database", async () => {
		const result = await callToolAs(demo, "answer_business_question", { question: "monthly_revenue", limit: 50 });
		const rows = result.structuredContent.rows as Record<string, unknown>[];
		expect(rows).toHaveLength(12);
		expect(sum(rows, "revenue")).toBeCloseTo(demoRevenue, 2);
	});

	it("best_customers is sorted best first and respects the limit", async () => {
		const result = await callToolAs(demo, "answer_business_question", { question: "best_customers", limit: 3 });
		const rows = result.structuredContent.rows as { spent: number }[];
		expect(rows).toHaveLength(3);
		expect(rows[0]!.spent).toBeGreaterThanOrEqual(rows[1]!.spent);
		expect(rows[1]!.spent).toBeGreaterThanOrEqual(rows[2]!.spent);
	});

	it("only ever reads the caller's own company", async () => {
		const mine = await callToolAs(double, "answer_business_question", { question: "revenue_by_category" });
		expect(sum(mine.structuredContent.rows, "revenue")).toBeCloseTo(demoRevenue * 2, 2);
		const theirs = await callToolAs(demo, "answer_business_question", { question: "revenue_by_category" });
		expect(sum(theirs.structuredContent.rows, "revenue")).toBeCloseTo(demoRevenue, 2);
	});

	it("a company with no sales gets an empty answer, not someone else's rows", async () => {
		const result = await callToolAs(empty, "answer_business_question", { question: "best_customers" });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent.rows).toEqual([]);
		expect(result.content[0]!.text).toContain("no matching sales");
	});

	it("ignores a company passed as an argument, and rejects an unknown question or limit", async () => {
		const sneaky = await callToolAs(empty, "answer_business_question", { question: "best_customers", orgId: "org_demo", org_id: "org_demo" });
		expect(sneaky.structuredContent.rows).toEqual([]);
		expect((await callToolAs(demo, "answer_business_question", { question: "DROP TABLE sales.orders" })).isError).toBe(true);
		expect((await callToolAs(demo, "answer_business_question", { question: "best_customers", limit: 500 })).isError).toBe(true);
		// ...and the data is still there.
		const [row] = await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = 'org_demo'");
		expect(row!.n).toBe(120);
	});

	it("answers many callers at once without mixing their companies up", async () => {
		const calls = Array.from({ length: 24 }, (_, i) => {
			const caller = i % 3 === 0 ? demo : i % 3 === 1 ? double : empty;
			return callToolAs(caller, "answer_business_question", { question: "average_order_value" }).then((r) => ({ who: caller.orgId, row: (r.structuredContent.rows as { revenue: number | null }[])[0]! }));
		});
		for (const { who, row } of await Promise.all(calls)) {
			if (who === "org_demo") expect(row.revenue).toBeCloseTo(demoRevenue, 2);
			if (who === "org_double") expect(row.revenue).toBeCloseTo(demoRevenue * 2, 2);
			if (who === "org_empty") expect(row.revenue).toBeNull();
		}
	});
});

describe("compare_designs", () => {
	it("shows the two cities, the crammed cells and the repeated customers in the flat design", async () => {
		const result = await callToolAs(demo, "compare_designs", { question: "revenue_by_city" });
		expect(result.isError).toBeUndefined();
		const { flat, normalized, anomalies } = result.structuredContent;
		// Same total money, but the flat design splits one customer across two cities.
		expect(sum(flat, "revenue")).toBeCloseTo(sum(normalized, "revenue"), 2);
		expect(flat.length).toBeGreaterThanOrEqual(normalized.length);
		expect(anomalies.customersWithSeveralCities).toEqual([{ email: "ayesha@example.com", cities: ["Karachi", "Lahore"] }]);
		expect(anomalies.spreadsheetRowsWithSeveralProductsInOneCell).toBe(4);
		expect(anomalies.averageRowsRepeatingEachCustomer).toBeGreaterThan(10);
		expect(result.content[0]!.text).toContain("ayesha@example.com: Karachi and Lahore");
	});

	it("a customer's spend is split in the flat design but whole in the normalized one", async () => {
		const result = await callToolAs(demo, "compare_designs", { question: "best_customers", limit: 50 });
		const named = (rows: { customer: string }[]) => rows.filter((r) => r.customer === "Ayesha Khan");
		expect(named(result.structuredContent.flat)).toHaveLength(2);
		expect(named(result.structuredContent.normalized)).toHaveLength(1);
	});

	it("reports nothing for a company with no data", async () => {
		const result = await callToolAs(empty, "compare_designs", { question: "best_customers" });
		expect(result.structuredContent.flat).toEqual([]);
		expect(result.structuredContent.anomalies.customersWithSeveralCities).toEqual([]);
	});
});

describe("the database is unreachable", () => {
	it("returns a clear error that does not reveal the connection string", async () => {
		const { env } = await import("./helpers");
		const hyperdrive = env as unknown as { HYPERDRIVE: { connectionString: string } };
		const real = hyperdrive.HYPERDRIVE;
		hyperdrive.HYPERDRIVE = { connectionString: "postgres://nobody:secretpw@127.0.0.1:1/none" };
		try {
			const result = await callToolAs(demo, "answer_business_question", { question: "best_customers" });
			expect(result.isError).toBe(true);
			expect(result.content[0]!.text).toContain("could not answer");
			expect(JSON.stringify(result)).not.toContain("secretpw");
		} finally {
			hyperdrive.HYPERDRIVE = real;
		}
	});
});
