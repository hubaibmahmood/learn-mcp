import { beforeAll, describe, expect, it } from "vitest";
import { query, seedCompany } from "./db-helpers";
import { callToolAs, type Caller } from "./helpers";

// list_orders names the products on each order, so a model needn't filter once per product to find them out.
const who: Caller = { userId: "user_lines", orgId: "org_lines", role: "member" };

beforeAll(async () => {
	await seedCompany(who.orgId);
});

describe("list_orders lines", () => {
	it("gives each order's own products and quantities, also when filtered by one product", async () => {
		const wanted = await query<{ order_no: string; product: string; quantity: number }>(
			`SELECT o.order_no, p.name AS product, i.quantity FROM sales.orders o
			 JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
			 JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			 WHERE o.org_id = $1`,
			[who.orgId],
		);
		const linesOf = (orderNo: string) => wanted.filter((w) => w.order_no === orderNo).map((w) => ({ product: w.product, quantity: w.quantity }));
		for (const args of [{ limit: 25 }, { limit: 25, product: wanted[0]!.product }]) {
			const result = await callToolAs(who, "list_orders", args);
			const orders = result.structuredContent.orders as { orderNo: string; items: number; lines: { product: string; quantity: number }[] }[];
			expect(orders.length).toBeGreaterThan(0);
			for (const order of orders) {
				expect(order.lines).toHaveLength(order.items);
				expect(order.lines).toEqual(expect.arrayContaining(linesOf(order.orderNo)));
				expect(order.lines).toHaveLength(linesOf(order.orderNo).length);
			}
		}
	});
});
