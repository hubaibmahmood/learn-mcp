import { beforeAll, describe, expect, it } from "vitest";
import type { Caller } from "./helpers";
import { query, seedCompany, withDb } from "./db-helpers";
import { callToolAs } from "./helpers";

// list_orders and get_sales_summary, called through the MCP handler as made-up signed-in people, against a real Postgres.
// org_demo has the demo data; org_orders_double has a copy where every quantity is doubled; org_orders_empty has nothing.
const demo: Caller = { userId: "user_demo", orgId: "org_demo", role: "member" };
const double: Caller = { userId: "user_double", orgId: "org_orders_double", role: "member" };
const empty: Caller = { userId: "user_empty", orgId: "org_orders_empty", role: "member" };

type Order = { orderId: number; orderNo: string; orderedOn: string; customer: string; city: string; items: number; total: number };

// Reads every page of list_orders with the same filters, the way a client would.
async function allPages(caller: Caller, filters: Record<string, unknown>, limit = 4) {
	const orders: Order[] = [];
	let cursor: string | undefined;
	let pages = 0;
	do {
		const result = await callToolAs(caller, "list_orders", { ...filters, limit, ...(cursor ? { cursor } : {}) });
		expect(result.isError).toBeUndefined();
		orders.push(...(result.structuredContent.orders as Order[]));
		cursor = result.structuredContent.nextCursor;
		pages++;
		expect(pages).toBeLessThan(100);
	} while (cursor);
	return { orders, pages };
}

let demoOrderCount: number;

beforeAll(async () => {
	await seedCompany("org_orders_double");
	await withDb((client) => client.query("UPDATE sales.order_items SET quantity = quantity * 2 WHERE org_id = 'org_orders_double'"));
	const [row] = await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = 'org_demo'");
	demoOrderCount = row!.n;
});

describe("list_orders", () => {
	it("returns one small page and a cursor, and the pages together are every order exactly once, newest first", async () => {
		expect(demoOrderCount).toBeGreaterThan(8);
		const first = await callToolAs(demo, "list_orders", { limit: 5 });
		expect(first.structuredContent.orders).toHaveLength(5);
		expect(first.structuredContent.nextCursor).toEqual(expect.any(String));

		const { orders, pages } = await allPages(demo, {}, 4);
		expect(orders).toHaveLength(demoOrderCount);
		expect(pages).toBe(Math.ceil(demoOrderCount / 4));
		expect(new Set(orders.map((o) => o.orderId)).size).toBe(demoOrderCount);
		for (let i = 1; i < orders.length; i++) {
			const a = orders[i - 1]!;
			const b = orders[i]!;
			expect(a.orderedOn > b.orderedOn || (a.orderedOn === b.orderedOn && a.orderId > b.orderId)).toBe(true);
		}
	});

	it("has no cursor on the last page, and totals match the database", async () => {
		const { orders } = await allPages(demo, {}, 25);
		const [expected] = await query<{ total: number }>("SELECT sum(quantity * unit_price)::float8 AS total FROM sales.order_items WHERE org_id = 'org_demo'");
		expect(orders.reduce((sum, o) => sum + o.total, 0)).toBeCloseTo(expected!.total, 2);
		const last = await callToolAs(demo, "list_orders", { limit: 25, from: "2000-01-01" });
		if (demoOrderCount <= 25) expect(last.structuredContent.nextCursor).toBeUndefined();
	});

	it("filters by date range, customer and product, and the filters combine", async () => {
		const all = (await allPages(demo, {}, 25)).orders;
		const middle = all[Math.floor(all.length / 2)]!.orderedOn;
		const ranged = (await allPages(demo, { from: middle, to: middle })).orders;
		expect(ranged.length).toBeGreaterThan(0);
		expect(ranged.every((o) => o.orderedOn === middle)).toBe(true);
		expect(ranged).toHaveLength(all.filter((o) => o.orderedOn === middle).length);

		const customer = all[0]!.customer;
		const byCustomer = (await allPages(demo, { customer: customer.slice(1, 5).toUpperCase() })).orders;
		expect(byCustomer.length).toBeGreaterThan(0);
		expect(byCustomer.every((o) => o.customer.toLowerCase().includes(customer.slice(1, 5).toLowerCase()))).toBe(true);

		const [prod] = await query<{ name: string }>("SELECT p.name FROM sales.products p JOIN sales.order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id WHERE p.org_id = 'org_demo' GROUP BY p.name ORDER BY count(*) DESC, p.name LIMIT 1");
		const [expectedProduct] = await query<{ n: number }>(
			"SELECT count(DISTINCT i.order_id)::int AS n FROM sales.order_items i JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = 'org_demo' AND p.name = $1",
			[prod!.name],
		);
		const byProduct = (await allPages(demo, { product: prod!.name })).orders;
		expect(byProduct).toHaveLength(expectedProduct!.n);

		const combined = (await allPages(demo, { product: prod!.name, customer: customer.slice(1, 5), from: middle })).orders;
		expect(combined.every((o) => o.orderedOn >= middle)).toBe(true);
		expect(combined.length).toBeLessThanOrEqual(byProduct.length);
	});

	it("treats % and _ in a filter as plain characters, not wildcards", async () => {
		for (const text of ["%", "_", "\\"]) {
			const result = await callToolAs(demo, "list_orders", { customer: text });
			expect(result.isError).toBeUndefined();
			expect(result.structuredContent.orders).toEqual([]);
		}
	});

	it("refuses a bad cursor, bad dates, a backwards range and an oversized page with a message the model can act on", async () => {
		const bad = await callToolAs(demo, "list_orders", { cursor: "not-a-cursor" });
		expect(bad.isError).toBe(true);
		expect(bad.content[0]!.text).toContain("cursor");
		expect((await callToolAs(demo, "list_orders", { from: "2026-02-30" })).isError).toBe(true);
		expect((await callToolAs(demo, "list_orders", { from: "next week" })).isError).toBe(true);
		expect((await callToolAs(demo, "list_orders", { from: "2026-05-02", to: "2026-05-01" })).isError).toBe(true);
		expect((await callToolAs(demo, "list_orders", { limit: 26 })).isError).toBe(true);
		expect((await callToolAs(demo, "list_orders", { limit: 0 })).isError).toBe(true);
	});

	it("keeps a full page small enough for the model's context", async () => {
		const result = await callToolAs(demo, "list_orders", { limit: 25 });
		expect(result.content[0]!.text.length).toBeLessThan(6_000);
	});

	it("only ever returns the caller's own company, even with another company's cursor", async () => {
		const mine = (await allPages(double, {}, 25)).orders;
		const demoIds = new Set((await allPages(demo, {}, 25)).orders.map((o) => o.orderNo));
		expect(mine).toHaveLength(demoOrderCount);
		const [ownIds] = await query<{ ids: string[] }>("SELECT array_agg(order_no) AS ids FROM sales.orders WHERE org_id = 'org_orders_double'");
		expect(mine.every((o) => ownIds!.ids.includes(o.orderNo))).toBe(true);
		// Same order numbers exist in both companies, but the totals show whose rows these are.
		expect(mine.reduce((s, o) => s + o.total, 0)).toBeGreaterThan((await allPages(demo, {}, 25)).orders.reduce((s, o) => s + o.total, 0) * 1.9);
		expect(demoIds.size).toBeGreaterThan(0);
		const demoFirst = await callToolAs(demo, "list_orders", { limit: 3 });
		// Another company's cursor is refused outright, with the same message as any invalid cursor.
		const crossed = await callToolAs(empty, "list_orders", { limit: 3, cursor: demoFirst.structuredContent.nextCursor });
		expect(crossed.isError).toBe(true);
		expect(crossed.content[0]!.text).toContain("not valid");
		expect(crossed.structuredContent).toBeUndefined();
		// So is the cursor of another PERSON in the same company, while its owner can still use it.
		const colleague: Caller = { ...demo, userId: "user_colleague" };
		const stolen = await callToolAs(colleague, "list_orders", { limit: 3, cursor: demoFirst.structuredContent.nextCursor });
		expect(stolen.isError).toBe(true);
		const own = await callToolAs(demo, "list_orders", { limit: 3, cursor: demoFirst.structuredContent.nextCursor });
		expect(own.isError).toBeUndefined();
		expect(own.structuredContent.orders.length).toBeGreaterThan(0);
		// And a cursor made the old way, from just a date and an order number, is not accepted.
		const old = btoa(JSON.stringify({ d: "2026-12-01", i: 5 })).replace(/=+$/, "");
		expect((await callToolAs(demo, "list_orders", { limit: 3, cursor: old })).isError).toBe(true);
	});

	it("says so plainly for a company with no orders", async () => {
		const result = await callToolAs(empty, "list_orders", {});
		expect(result.structuredContent.orders).toEqual([]);
		expect(result.content[0]!.text).toContain("No orders");
	});
});

describe("get_sales_summary", () => {
	it("totals by month add up to the database's revenue, most recent month first", async () => {
		const result = await callToolAs(demo, "get_sales_summary", { group_by: "month", limit: 50 });
		expect(result.isError).toBeUndefined();
		const groups = result.structuredContent.groups as { month: string; orders: number; units: number; revenue: number }[];
		const [expected] = await query<{ revenue: number; orders: number; units: number }>(
			"SELECT sum(i.quantity * i.unit_price)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units FROM sales.orders o JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = 'org_demo'",
		);
		expect(groups.reduce((s, g) => s + g.revenue, 0)).toBeCloseTo(expected!.revenue, 2);
		expect(groups.reduce((s, g) => s + g.orders, 0)).toBe(expected!.orders);
		expect(result.structuredContent.total).toEqual({ orders: expected!.orders, units: expected!.units, revenue: expected!.revenue });
		expect(groups.map((g) => g.month)).toEqual([...groups.map((g) => g.month)].sort().reverse());
		expect(result.structuredContent.moreGroups).toBe(false);
	});

	it("agrees with answer_business_question for the same grouping", async () => {
		const summary = await callToolAs(demo, "get_sales_summary", { group_by: "product", limit: 5 });
		const fixed = await callToolAs(demo, "answer_business_question", { question: "top_products_by_revenue", limit: 5 });
		const a = (summary.structuredContent.groups as { product: string; revenue: number }[]).map((g) => [g.product, g.revenue]);
		const b = (fixed.structuredContent.rows as { product: string; revenue: number }[]).map((g) => [g.product, g.revenue]);
		expect(a).toEqual(b);
		const customers = await callToolAs(demo, "get_sales_summary", { group_by: "customer", limit: 5 });
		const best = await callToolAs(demo, "answer_business_question", { question: "best_customers", limit: 5 });
		expect((customers.structuredContent.groups as { customer: string; revenue: number }[]).map((g) => [g.customer, g.revenue])).toEqual(
			(best.structuredContent.rows as { customer: string; spent: number }[]).map((g) => [g.customer, g.spent]),
		);
	});

	it("limits the groups, says when more exist, and still gives the full total", async () => {
		const small = await callToolAs(demo, "get_sales_summary", { group_by: "product", limit: 2 });
		expect(small.structuredContent.groups).toHaveLength(2);
		expect(small.structuredContent.moreGroups).toBe(true);
		const full = await callToolAs(demo, "get_sales_summary", { group_by: "product", limit: 50 });
		expect(small.structuredContent.total).toEqual(full.structuredContent.total);
	});

	it("respects a date range", async () => {
		const months = await callToolAs(demo, "get_sales_summary", { group_by: "month", limit: 50 });
		const oldest = (months.structuredContent.groups as { month: string }[]).at(-1)!.month;
		const one = await callToolAs(demo, "get_sales_summary", { group_by: "month", from: `${oldest}-01`, to: `${oldest}-28` });
		expect(one.isError).toBeUndefined();
		const groups = one.structuredContent.groups as { month: string }[];
		expect(groups.every((g) => g.month === oldest)).toBe(true);
		expect(one.structuredContent.total.revenue).toBeLessThan(months.structuredContent.total.revenue);
	});

	it("only totals the caller's own company", async () => {
		const mine = await callToolAs(double, "get_sales_summary", { group_by: "customer" });
		const theirs = await callToolAs(demo, "get_sales_summary", { group_by: "customer" });
		expect(mine.structuredContent.total.units).toBe(theirs.structuredContent.total.units * 2);
		expect(mine.structuredContent.total.orders).toBe(theirs.structuredContent.total.orders);
	});

	it("returns zeros for an empty company and refuses a bad group or a backwards range", async () => {
		const none = await callToolAs(empty, "get_sales_summary", { group_by: "month" });
		expect(none.structuredContent.groups).toEqual([]);
		expect(none.structuredContent.total).toEqual({ orders: 0, units: 0, revenue: 0 });
		expect((await callToolAs(demo, "get_sales_summary", { group_by: "region" })).isError).toBe(true);
		expect((await callToolAs(demo, "get_sales_summary", { group_by: "month", from: "2026-05-02", to: "2026-05-01" })).isError).toBe(true);
	});
});
