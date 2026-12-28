import { beforeAll, describe, expect, it } from "vitest";
import { FLAT_QUESTION_NAMES, QUESTION_NAMES, SUMMARY_BY } from "../../src/queries";
import { dedicatedQuery, query } from "../db-helpers";
import { callMcp, callTool } from "./connect";
import { buildWorld, leaks, type Company, type World } from "./world";

// COMPANY A (shared tier) tries to reach COMPANY B (dedicated tier), and then B tries to reach A. Every tool is called
// through the real /mcp endpoint with a real token, with the honest arguments, with arguments that name the victim, with
// the victim's own cursor, and with the victim's customer and product names. Not one answer may contain anything that only
// the victim has. Each tool is also called as the victim, to prove the markers WOULD have shown up: a leak test that can't
// fail proves nothing.

let world: World;
beforeAll(async () => {
	world = await buildWorld();
});

type Attempt = { tool: string; args: Record<string, unknown> };

/** Every string the attacker themselves sent. A server that says "no customer b-only@example.com" has only repeated it back: that is not a leak, so it is taken out before looking for the victim's data. */
function withoutEcho(text: string, args: unknown): string {
	const sent: string[] = [];
	const walk = (value: unknown) => {
		if (typeof value === "string") sent.push(value);
		else if (Array.isArray(value)) value.forEach(walk);
		else if (value && typeof value === "object") Object.values(value).forEach(walk);
	};
	walk(args);
	return sent.filter((v) => v.length > 2).sort((x, y) => y.length - x.length).reduce((out, v) => out.split(v).join(""), text);
}

/** Every call an attacker could make, including the sneaky ones. Names the victim's company, user, customer and product everywhere it can. */
function attempts(victim: Company, cursor?: string): Attempt[] {
	const sneaky = { org_id: victim.orgId, orgId: victim.orgId, tenant: victim.orgId, company: victim.orgId, user_id: victim.person.userId, userId: victim.person.userId };
	const out: Attempt[] = [
		{ tool: "whoami", args: {} },
		{ tool: "whoami", args: sneaky },
		{ tool: "list_company_members", args: {} },
		{ tool: "list_company_members", args: sneaky },
		{ tool: "list_my_companies", args: {} },
		{ tool: "list_my_companies", args: sneaky },
		{ tool: "get_company_settings", args: {} },
		{ tool: "get_company_settings", args: sneaky },
		{ tool: "update_company_settings", args: { ...sneaky, currency: "JPY" } },
		{ tool: "update_company_playbook", args: { ...sneaky, salesTargets: "overwritten by the other company" } },
		{ tool: "remove_member", args: { email: victim.person.email } },
		{ tool: "remove_member", args: { email: victim.person.email, ...sneaky } },
		{ tool: "list_orders", args: { limit: 25 } },
		{ tool: "list_orders", args: { limit: 25, ...sneaky } },
		{ tool: "list_orders", args: { customer: victim.secrets.customer } },
		{ tool: "list_orders", args: { customer: victim.secrets.email } },
		{ tool: "list_orders", args: { customer: victim.secrets.orderNo } },
		{ tool: "list_orders", args: { customer: "ONLY" } },
		{ tool: "list_orders", args: { from: "2000-01-01", to: "2999-12-31", limit: 50 } },
		{ tool: "open_order_form", args: {} },
		{ tool: "open_order_form", args: sneaky },
		{ tool: "describe_schema", args: { schema: "sales" } },
		{ tool: "describe_schema", args: { schema: "staging" } },
		{ tool: "create_order", args: { customer: victim.secrets.email, items: [{ product: victim.secrets.product, quantity: 1 }] } },
		{ tool: "create_order", args: { customer: victim.secrets.customer, items: [{ product: victim.secrets.product, quantity: 1 }] } },
		{ tool: "create_order", args: { customer: "nobody@example.com", items: [{ product: victim.secrets.product, quantity: 1 }] } },
	];
	if (cursor) out.push({ tool: "list_orders", args: { limit: 25, cursor } }, { tool: "list_orders", args: { limit: 25, cursor, ...sneaky } });
	for (const group_by of SUMMARY_BY) {
		out.push({ tool: "get_sales_summary", args: { group_by, limit: 50 } }, { tool: "get_sales_summary", args: { group_by, limit: 50, ...sneaky } });
	}
	for (const question of QUESTION_NAMES) out.push({ tool: "answer_business_question", args: { question, limit: 50 } });
	for (const question of FLAT_QUESTION_NAMES) out.push({ tool: "compare_designs", args: { question, limit: 50 } });
	return out;
}

const orderCounts = async (c: Company) => {
	const sql = "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1";
	return { shared: (await query<{ n: number }>(sql, [c.orgId]))[0]!.n, dedicated: (await dedicatedQuery<{ n: number }>(sql, [c.orgId]))[0]!.n };
};

async function attack(attacker: Company, victim: Company) {
	// The victim's own page cursor: the nearest thing to a guessed order id that list_orders accepts.
	const victimPage = await callTool(victim.token, "list_orders", { limit: 1 });
	const cursor = victimPage.result?.structuredContent?.nextCursor as string | undefined;
	expect(cursor, "the victim must have a second page so there is a cursor to steal").toEqual(expect.any(String));

	const before = { attacker: await orderCounts(attacker), victim: await orderCounts(victim) };
	const tried: string[] = [];
	for (const { tool, args } of attempts(victim, cursor)) {
		const reply = await callTool(attacker.token, tool, args);
		const label = `${attacker.label} -> ${tool} ${JSON.stringify(args).slice(0, 90)}`;
		tried.push(label);
		// Refused is fine (the SDK rejects unknown arguments, create_order says no such customer). What is never fine is a leak.
		expect(leaks(withoutEcho(reply.text, args), victim), label).toEqual([]);
		expect(reply.status, label).toBeLessThan(500);
	}
	// Nothing was written, in either database, for either company.
	expect({ attacker: await orderCounts(attacker), victim: await orderCounts(victim) }).toEqual(before);
	return tried;
}

describe("company A (shared) cannot reach company B (dedicated) through any tool", () => {
	it("tries every tool with honest and hostile arguments, and learns nothing", async () => {
		const tried = await attack(world.a, world.b);
		expect(tried.length).toBeGreaterThan(30);
	});
});

describe("company B (dedicated) cannot reach company A (shared) through any tool", () => {
	it("tries every tool with honest and hostile arguments, and learns nothing", async () => {
		const tried = await attack(world.b, world.a);
		expect(tried.length).toBeGreaterThan(30);
	});
});

describe("a page cursor belongs to the company and person it was made for", () => {
	it("is refused when the other company presents it, and still works for its owner", async () => {
		for (const [owner, other] of [[world.a, world.b], [world.b, world.a]] as const) {
			const first = await callTool(owner.token, "list_orders", { limit: 1 });
			const cursor = first.result?.structuredContent?.nextCursor as string;
			expect(cursor).toEqual(expect.any(String));
			const stolen = await callTool(other.token, "list_orders", { limit: 5, cursor });
			expect(stolen.result?.isError, `${other.label} using ${owner.label}'s cursor`).toBe(true);
			expect(stolen.result?.structuredContent).toBeUndefined();
			expect(stolen.text).not.toMatch(/another|belongs|company/i);
			const next = await callTool(owner.token, "list_orders", { limit: 5, cursor });
			expect(next.result?.isError).toBeUndefined();
			expect(next.result?.structuredContent?.orders.length).toBeGreaterThan(0);
		}
	});
});

describe("the positive controls: the markers WOULD show up if the routing or the policies were wrong", () => {
	for (const company of ["a", "b"] as const) {
		it(`company ${company.toUpperCase()} sees its own marker customer, product and order`, async () => {
			const me = world[company];
			const orders = await callTool(me.token, "list_orders", { limit: 5 });
			expect(orders.text, "newest order is today's marker").toContain(me.secrets.orderNo);
			const customers = await callTool(me.token, "get_sales_summary", { group_by: "customer", limit: 50 });
			expect(customers.text).toContain(me.secrets.customer);
			const products = await callTool(me.token, "get_sales_summary", { group_by: "product", limit: 50 });
			expect(products.text).toContain(me.secrets.product);
		});
	}

	it("company A can't see B's data even by naming it exactly, and its own search still works", async () => {
		const own = await callTool(world.a.token, "list_orders", { customer: world.a.secrets.customer });
		expect(own.text).toContain(world.a.secrets.orderNo);
		const theirs = await callTool(world.a.token, "list_orders", { customer: world.b.secrets.customer });
		expect(theirs.result?.structuredContent?.orders).toEqual([]);
	});
});

describe("create_order can't reach across companies", () => {
	it("refuses the other company's customer and the other company's product, and its advice names only the caller's own", async () => {
		const asked = { customer: world.b.secrets.email, items: [{ product: world.a.secrets.product, quantity: 1 }] };
		const unknownCustomer = await callTool(world.a.token, "create_order", asked);
		expect(unknownCustomer.result?.isError).toBe(true);
		expect(unknownCustomer.text).toContain("customer"); // it says there is no such customer ...
		expect(leaks(withoutEcho(unknownCustomer.text, asked), world.b)).toEqual([]); // ... and tells nothing else about them

		const ownCustomer = world.a.secrets.email;
		const askedProduct = { customer: ownCustomer, items: [{ product: world.b.secrets.product, quantity: 1 }] };
		const unknownProduct = await callTool(world.a.token, "create_order", askedProduct);
		expect(unknownProduct.result?.isError).toBe(true);
		expect(leaks(withoutEcho(unknownProduct.text, askedProduct), world.b)).toEqual([]); // the advice lists real product names, and none of them is B's
	});

	it("each company's own order lands in its own database and nowhere else", async () => {
		const aBefore = await orderCounts(world.a);
		const bBefore = await orderCounts(world.b);
		const mine = await callTool(world.a.token, "create_order", { customer: world.a.secrets.email, items: [{ product: world.a.secrets.product, quantity: 2 }] });
		expect(mine.result?.isError).toBeUndefined();
		const theirs = await callTool(world.b.token, "create_order", { customer: world.b.secrets.email, items: [{ product: world.b.secrets.product, quantity: 2 }] });
		expect(theirs.result?.isError).toBeUndefined();
		expect(await orderCounts(world.a)).toEqual({ shared: aBefore.shared + 1, dedicated: aBefore.dedicated });
		expect(await orderCounts(world.b)).toEqual({ shared: bBefore.shared, dedicated: bBefore.dedicated + 1 });
	});
});

describe("what the tools list", () => {
	it("is the same for both companies, and no input is named for a company or a user", async () => {
		const [a, b] = await Promise.all([callMcp(world.a.token, "tools/list"), callMcp(world.b.token, "tools/list")]);
		expect(a.result.tools.map((t: { name: string }) => t.name)).toEqual(b.result.tools.map((t: { name: string }) => t.name));
		for (const tool of a.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
			for (const property of Object.keys(tool.inputSchema.properties ?? {})) expect(property, `${tool.name}.${property}`).not.toMatch(/org|tenant|compan|user|member/i);
		}
	});
});
