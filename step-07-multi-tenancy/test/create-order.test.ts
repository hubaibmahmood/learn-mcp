import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Caller } from "../src/caller";
import { query, seedCompany, withDb } from "./db-helpers";
import { callToolAs, rpcAs } from "./helpers";

// create_order, called through the MCP handler as made-up signed-in people, against a real Postgres.
// org_buyer_a and org_buyer_b each have a copy of the demo company's sales.
const a: Caller = { userId: "user_a", orgId: "org_buyer_a", role: "member" };
const b: Caller = { userId: "user_b", orgId: "org_buyer_b", role: "member" };
const empty: Caller = { userId: "user_empty", orgId: "org_buyer_empty", role: "member" };

const today = new Date().toISOString().slice(0, 10);
const count = async (org: string) => ((await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1", [org]))[0]!.n);
const itemCount = async (org: string) => ((await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.order_items WHERE org_id = $1", [org]))[0]!.n);

let customerEmail: string;
let customerName: string;
let productA: { name: string; price: number };
let productB: { name: string; price: number };

beforeAll(async () => {
	await seedCompany("org_buyer_a");
	await seedCompany("org_buyer_b");
	const [customer] = await query<{ email: string; name: string }>("SELECT email, name FROM sales.customers WHERE org_id = 'org_buyer_a' ORDER BY customer_id LIMIT 1");
	customerEmail = customer!.email;
	customerName = customer!.name;
	const products = await query<{ name: string; price: number }>("SELECT name, list_price::float8 AS price FROM sales.products WHERE org_id = 'org_buyer_a' ORDER BY product_id LIMIT 2");
	productA = products[0]!;
	productB = products[1]!;
	// A customer that exists only in company A, and two customers with the same name in company B.
	await withDb(async (client) => {
		await client.query("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ('org_buyer_a', 9001, 'Only A Trading', 'only-a@example.com', 'Lahore')");
		await client.query("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ('org_buyer_b', 9001, 'Twin Name', 'twin1@example.com', 'Lahore'), ('org_buyer_b', 9002, 'Twin Name', 'twin2@example.com', 'Karachi')");
		// A trap that makes the SECOND insert of a special order fail, to prove the first insert is undone with it.
		await client.query(`CREATE FUNCTION public.fail_on_777() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.quantity = 777 THEN RAISE EXCEPTION 'planted failure'; END IF; RETURN NEW; END $$`);
		await client.query("CREATE TRIGGER fail_on_777 BEFORE INSERT ON sales.order_items FOR EACH ROW EXECUTE FUNCTION public.fail_on_777()");
	});
});

afterAll(async () => {
	await withDb(async (client) => {
		await client.query("DROP TRIGGER IF EXISTS fail_on_777 ON sales.order_items");
		await client.query("DROP FUNCTION IF EXISTS public.fail_on_777()");
	});
});

describe("create_order", () => {
	it("is listed as a write tool that adds rows but never destroys or repeats safely", async () => {
		const { result } = await rpcAs(a, "tools/list", {});
		const tool = result.tools.find((t: { name: string }) => t.name === "create_order");
		expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
		expect(JSON.stringify(tool.inputSchema)).not.toMatch(/orgId|org_id|userId|unit_price|unitPrice|"sql"/);
	});

	it("saves the order and its items together, pricing each line from the product's list price", async () => {
		const before = { orders: await count("org_buyer_a"), items: await itemCount("org_buyer_a") };
		const [{ max }] = await query<{ max: number }>("SELECT max(order_id) AS max FROM sales.orders WHERE org_id = 'org_buyer_a'").then((r) => r as unknown as { max: number }[]);
		const result = await callToolAs(a, "create_order", {
			customer: customerEmail.toUpperCase(),
			items: [
				{ product: productA.name.toLowerCase(), quantity: 3 },
				{ product: productB.name, quantity: 1 },
			],
		});
		expect(result.isError).toBeUndefined();
		const order = result.structuredContent;
		expect(order.orderId).toBe(max + 1);
		expect(order.orderNo).toBe(`SO-${String(max + 1).padStart(4, "0")}`);
		expect(order.orderedOn).toBe(today);
		expect(order.customer.email).toBe(customerEmail);
		expect(order.items).toHaveLength(2);
		expect(order.total).toBeCloseTo(3 * productA.price + productB.price, 2);
		expect(await count("org_buyer_a")).toBe(before.orders + 1);
		expect(await itemCount("org_buyer_a")).toBe(before.items + 2);

		const rows = await query<{ name: string; quantity: number; unit_price: number }>(
			"SELECT p.name, i.quantity, i.unit_price::float8 AS unit_price FROM sales.order_items i JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = 'org_buyer_a' AND i.order_id = $1 ORDER BY p.name",
			[order.orderId],
		);
		expect(rows).toContainEqual({ name: productA.name, quantity: 3, unit_price: productA.price });
		// The new order is the newest one list_orders shows.
		const list = await callToolAs(a, "list_orders", { limit: 1 });
		expect(list.structuredContent.orders[0].orderNo).toBe(order.orderNo);
	});

	it("keeps the price paid on the order when the list price changes later", async () => {
		const result = await callToolAs(a, "create_order", { customer: customerName, items: [{ product: productA.name, quantity: 2 }] });
		const id = result.structuredContent.orderId;
		await withDb((client) => client.query("UPDATE sales.products SET list_price = list_price + 5 WHERE org_id = 'org_buyer_a' AND name = $1", [productA.name]));
		const [row] = await query<{ unit_price: number }>("SELECT unit_price::float8 AS unit_price FROM sales.order_items WHERE org_id = 'org_buyer_a' AND order_id = $1", [id]);
		expect(row!.unit_price).toBe(productA.price);
		await withDb((client) => client.query("UPDATE sales.products SET list_price = list_price - 5 WHERE org_id = 'org_buyer_a' AND name = $1", [productA.name]));
	});

	it("accepts a past date and refuses a future one", async () => {
		const past = await callToolAs(a, "create_order", { customer: customerEmail, items: [{ product: productA.name, quantity: 1 }], ordered_on: "2025-01-15" });
		expect(past.structuredContent.orderedOn).toBe("2025-01-15");
		const before = await count("org_buyer_a");
		const future = await callToolAs(a, "create_order", { customer: customerEmail, items: [{ product: productA.name, quantity: 1 }], ordered_on: "2999-01-01" });
		expect(future.isError).toBe(true);
		expect(future.content[0]!.text).toContain("future");
		expect(await count("org_buyer_a")).toBe(before);
	});

	it("saves NOTHING when the database fails part-way (the order row is undone with the items)", async () => {
		const before = { orders: await count("org_buyer_a"), items: await itemCount("org_buyer_a") };
		const result = await callToolAs(a, "create_order", { customer: customerEmail, items: [{ product: productA.name, quantity: 1 }, { product: productB.name, quantity: 777 }] });
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("could not answer");
		expect(JSON.stringify(result)).not.toContain("planted failure");
		expect(await count("org_buyer_a")).toBe(before.orders);
		expect(await itemCount("org_buyer_a")).toBe(before.items);
	});

	it("rejects an unknown product with a recoverable message, listing real names, and saves nothing", async () => {
		const before = { orders: await count("org_buyer_a"), items: await itemCount("org_buyer_a") };
		const result = await callToolAs(a, "create_order", { customer: customerEmail, items: [{ product: productA.name, quantity: 1 }, { product: "Flux Capacitor", quantity: 1 }] });
		expect(result.isError).toBe(true);
		const text = result.content[0]!.text;
		expect(text).toContain('"Flux Capacitor"');
		expect(text).toContain("Nothing was created");
		expect(text).toContain(productB.name);
		expect(await count("org_buyer_a")).toBe(before.orders);
		expect(await itemCount("org_buyer_a")).toBe(before.items);
	});

	it("rejects an unknown or ambiguous customer with advice", async () => {
		const unknown = await callToolAs(a, "create_order", { customer: "nobody@example.com", items: [{ product: productA.name, quantity: 1 }] });
		expect(unknown.isError).toBe(true);
		expect(unknown.content[0]!.text).toContain("No customer matches");
		const twin = await callToolAs(b, "create_order", { customer: "twin name", items: [{ product: productA.name, quantity: 1 }] });
		expect(twin.isError).toBe(true);
		expect(twin.content[0]!.text).toContain("exact email");
		const byEmail = await callToolAs(b, "create_order", { customer: "twin2@example.com", items: [{ product: productA.name, quantity: 1 }] });
		expect(byEmail.isError).toBeUndefined();
		expect(byEmail.structuredContent.customer.name).toBe("Twin Name");
	});

	it("validates its input strictly before touching the database", async () => {
		const before = await count("org_buyer_a");
		const item = { product: productA.name, quantity: 1 };
		const bad: Record<string, unknown>[] = [
			{ customer: customerEmail, items: [] },
			{ customer: customerEmail, items: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) },
			{ customer: customerEmail, items: [item, { ...item, product: productA.name.toUpperCase() }] },
			{ customer: customerEmail, items: [{ ...item, quantity: 0 }] },
			{ customer: customerEmail, items: [{ ...item, quantity: 1.5 }] },
			{ customer: customerEmail, items: [{ ...item, quantity: 10_001 }] },
			{ customer: customerEmail, items: [{ ...item, quantity: "3" }] },
			{ customer: "", items: [item] },
			{ customer: customerEmail, items: [{ ...item, product: "" }] },
			{ customer: customerEmail, items: [item], ordered_on: "2026-13-45" },
			{ customer: customerEmail, items: [item], ordered_on: "yesterday" },
			// Nothing the model could use to name a company, a user or a price.
			{ customer: customerEmail, items: [item], orgId: "org_buyer_b" },
			{ customer: customerEmail, items: [item], org_id: "org_buyer_b" },
			{ customer: customerEmail, items: [{ ...item, unit_price: 0.01 }] },
			{ items: [item] },
		];
		for (const args of bad) {
			const result = await callToolAs(a, "create_order", args);
			expect(result.isError, JSON.stringify(args)).toBe(true);
			expect(result.content[0]!.text.length).toBeGreaterThan(10);
		}
		expect(await count("org_buyer_a")).toBe(before);
	});

	it("gives the validation message in words the model can use", async () => {
		const result = await callToolAs(a, "create_order", { customer: customerEmail, items: [{ product: productA.name, quantity: 0 }] });
		expect(result.content[0]!.text).toContain("quantity must be at least 1");
	});

	it("only creates in the caller's own company, and cannot see another company's customers", async () => {
		const beforeA = await count("org_buyer_a");
		const crossed = await callToolAs(b, "create_order", { customer: "only-a@example.com", items: [{ product: productA.name, quantity: 1 }] });
		expect(crossed.isError).toBe(true);
		expect(await count("org_buyer_a")).toBe(beforeA);
		const ok = await callToolAs(a, "create_order", { customer: "only-a@example.com", items: [{ product: productA.name, quantity: 1 }] });
		expect(ok.isError).toBeUndefined();
		const [row] = await query<{ org_id: string }>("SELECT org_id FROM sales.orders WHERE order_no = $1 AND customer_id = 9001 AND org_id IN ('org_buyer_a','org_buyer_b') ORDER BY org_id", [ok.structuredContent.orderNo]);
		expect(row!.org_id).toBe("org_buyer_a");
	});

	it("a company with no customers or products is told so, not crashed", async () => {
		const result = await callToolAs(empty, "create_order", { customer: "x@example.com", items: [{ product: "Anything", quantity: 1 }] });
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("No customer matches");
	});

	it("gives simultaneous orders different numbers and loses none", async () => {
		const before = await count("org_buyer_b");
		const results = await Promise.all(
			Array.from({ length: 6 }, () => callToolAs(b, "create_order", { customer: "twin1@example.com", items: [{ product: productA.name, quantity: 1 }] })),
		);
		expect(results.every((r) => r.isError === undefined)).toBe(true);
		const ids = results.map((r) => r.structuredContent.orderId as number);
		expect(new Set(ids).size).toBe(6);
		expect(await count("org_buyer_b")).toBe(before + 6);
	});
});
