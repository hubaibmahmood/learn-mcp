import { beforeAll, describe, expect, it } from "vitest";
import { connectionStringFor, TenantRoutingError } from "../src/for-tenant";
import { dedicatedQuery, query, seedCompany, seedDedicatedCompany } from "./db-helpers";
import { callToolAs, type Caller } from "./helpers";

// THE TENANT ROUTER (src/for-tenant.ts). A shared company is served from the shared database, a dedicated company from
// its own database, and the tools can't tell which. The two test databases have the same tables (same migrations), and
// each company's rows exist in only ONE of them, so a call that reaches the wrong database finds nothing.

const shared: Caller = { userId: "user_shared", orgId: "org_router_shared", role: "member" };
const big: Caller = { userId: "user_big", orgId: "org_router_big", role: "member", tier: "dedicated" };
// The same company as `big`, but described as shared: what a wrong route would look like.
const bigMisrouted: Caller = { ...big, tier: "shared", databaseBinding: null };
const smallMisrouted: Caller = { ...shared, tier: "dedicated" };

const orderCount = (rows: { n: number }[]) => rows[0]!.n;
const countIn = (run: typeof query, orgId: string) => run<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1", [orgId]).then(orderCount);

beforeAll(async () => {
	await seedCompany(shared.orgId); // only in the shared database
	await seedDedicatedCompany(big.orgId); // only in the dedicated database
});

describe("routing by tier", () => {
	it("serves a shared company from the shared database", async () => {
		const result = await callToolAs(shared, "list_orders", { limit: 5 });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent.orders.length).toBeGreaterThan(0);
	});

	it("serves a dedicated company from its own database", async () => {
		expect(await countIn(query, big.orgId)).toBe(0); // nothing for it in the shared database
		expect(await countIn(dedicatedQuery, big.orgId)).toBeGreaterThan(0);
		const result = await callToolAs(big, "list_orders", { limit: 5 });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent.orders.length).toBeGreaterThan(0);
	});

	it("never falls through to the other database: a wrong route finds nothing", async () => {
		const wrongForBig = await callToolAs(bigMisrouted, "list_orders", { limit: 5 });
		expect(wrongForBig.structuredContent.orders).toEqual([]);
		const wrongForSmall = await callToolAs(smallMisrouted, "list_orders", { limit: 5 });
		expect(wrongForSmall.structuredContent.orders).toEqual([]);
	});

	it("runs every tool the same way on both tiers", async () => {
		for (const [name, args] of [["get_sales_summary", { group_by: "month" }], ["describe_schema", {}], ["answer_business_question", { question: "average_order_value" }]] as const) {
			expect((await callToolAs(shared, name, args)).isError, `${name} on shared`).toBeUndefined();
			expect((await callToolAs(big, name, args)).isError, `${name} on dedicated`).toBeUndefined();
		}
	});

	it("writes a dedicated company's order into its own database only, and a shared company's into the shared one", async () => {
		const customer = (await dedicatedQuery<{ email: string }>("SELECT email FROM sales.customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [big.orgId]))[0]!;
		const product = (await dedicatedQuery<{ name: string }>("SELECT name FROM sales.products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [big.orgId]))[0]!;
		const before = await countIn(dedicatedQuery, big.orgId);
		const made = await callToolAs(big, "create_order", { customer: customer.email, items: [{ product: product.name, quantity: 2 }] });
		expect(made.isError).toBeUndefined();
		expect(await countIn(dedicatedQuery, big.orgId)).toBe(before + 1);
		expect(await countIn(query, big.orgId)).toBe(0);

		const sharedCustomer = (await query<{ email: string }>("SELECT email FROM sales.customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [shared.orgId]))[0]!;
		const sharedProduct = (await query<{ name: string }>("SELECT name FROM sales.products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [shared.orgId]))[0]!;
		const sharedBefore = await countIn(query, shared.orgId);
		expect((await callToolAs(shared, "create_order", { customer: sharedCustomer.email, items: [{ product: sharedProduct.name, quantity: 1 }] })).isError).toBeUndefined();
		expect(await countIn(query, shared.orgId)).toBe(sharedBefore + 1);
		expect(await countIn(dedicatedQuery, shared.orgId)).toBe(0);
	});

	it("keeps row-level security on in the dedicated database too: two companies there stay apart", async () => {
		const neighbour: Caller = { userId: "user_neighbour", orgId: "org_router_neighbour", role: "member", tier: "dedicated" };
		await seedDedicatedCompany(neighbour.orgId);
		const [own, others] = await Promise.all([callToolAs(neighbour, "list_orders", { limit: 25 }), callToolAs(big, "list_orders", { limit: 25 })]);
		const ownOrders = own.structuredContent.orders as { orderNo?: string; order_no?: string }[];
		expect(ownOrders.length).toBeGreaterThan(0);
		// Both companies hold a copy of the same demo data, so each sees exactly its own copy, not a doubled list.
		expect(ownOrders.length).toBe((others.structuredContent.orders as unknown[]).length);
		const total = (await dedicatedQuery<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id IN ($1, $2)", [big.orgId, neighbour.orgId]))[0]!.n;
		expect(total).toBeGreaterThanOrEqual(ownOrders.length * 2);
	});
});

describe("connectionStringFor fails closed", () => {
	const bindings = { HYPERDRIVE: { connectionString: "postgres://shared" }, HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://enterprise" }, DB: { connectionString: "postgres://not-a-hyperdrive" } };

	it("picks the shared binding for a shared company and the named one for a dedicated company", () => {
		expect(connectionStringFor({ tier: "shared", databaseBinding: null }, bindings)).toBe("postgres://shared");
		expect(connectionStringFor({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" }, bindings)).toBe("postgres://enterprise");
	});

	it("refuses a dedicated company with no binding, a binding the Worker doesn't have, or one that isn't a Hyperdrive name", () => {
		for (const databaseBinding of [null, "", "HYPERDRIVE_MISSING", "HYPERDRIVE", "DB", "BETTER_AUTH_SECRET", "hyperdrive_enterprise", "HYPERDRIVE_ENTERPRISE; DROP"]) {
			expect(() => connectionStringFor({ tier: "dedicated", databaseBinding }, bindings), String(databaseBinding)).toThrow(TenantRoutingError);
		}
	});

	it("never hands a dedicated company the shared database when its own is missing", () => {
		expect(() => connectionStringFor({ tier: "dedicated", databaseBinding: "HYPERDRIVE_GONE" }, { HYPERDRIVE: bindings.HYPERDRIVE })).toThrow("HYPERDRIVE_GONE");
		expect(() => connectionStringFor({ tier: "shared", databaseBinding: null }, {})).toThrow(TenantRoutingError);
	});

	it("a tool call for an unroutable company returns the generic database error and no data", async () => {
		const lost: Caller = { userId: "user_lost", orgId: "org_router_shared", role: "member", tier: "dedicated", databaseBinding: "HYPERDRIVE_GONE" };
		const result = await callToolAs(lost, "list_orders", { limit: 5 });
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("could not answer");
		expect(JSON.stringify(result)).not.toContain("postgres://");
	});
});

// "Make sure no tool code knows which tier it is using": the tool files never mention the tier, the binding or Hyperdrive.
const toolSources = import.meta.glob(["../src/sales-tools.ts", "../src/order-tools.ts", "../src/members.ts", "../src/whoami.ts", "../src/company.ts", "../src/settings.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("tool code does not know the tier", () => {
	it("scans the six tool files", () => {
		expect(Object.keys(toolSources)).toHaveLength(6);
	});
	for (const [file, source] of Object.entries(toolSources)) {
		it(`${file.split("/").pop()} never reads tier, databaseBinding or a Hyperdrive binding`, () => {
			const code = source.replace(/\/\/[^\n]*/g, "");
			expect(code).not.toMatch(/\btier\b|databaseBinding|HYPERDRIVE|connectionString|control\.tenants/);
		});
	}
});
