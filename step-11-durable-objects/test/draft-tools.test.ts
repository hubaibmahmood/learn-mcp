import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { SUBMIT_TIMEOUT_MS, userStateFor, type Draft } from "../src/user-state";
import { query, seedCompany } from "./db-helpers";
import { callToolAs, rpcAs, type Caller } from "./helpers";

// The draft tools, called through the MCP handler, against a real Postgres and a real Durable Object.
const ORG = "org_draft";
// A new person per test, so no test sees another's draft.
let people = 0;
const rep = (): Caller => ({ userId: `user_draft_${++people}`, orgId: ORG, role: "member" });

let email: string;
let product: string;
let other: string;
const orders = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1", [ORG]))[0]!.n;
const view = async (who: Caller) => (await callToolAs(who, "view_draft")).structuredContent;

beforeAll(async () => {
	await seedCompany(ORG);
	email = (await query<{ email: string }>("SELECT email FROM sales.customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [ORG]))[0]!.email;
	const products = await query<{ name: string }>("SELECT name FROM sales.products WHERE org_id = $1 ORDER BY product_id LIMIT 2", [ORG]);
	product = products[0]!.name;
	other = products[1]!.name;
});

describe("the draft tools", () => {
	it("are annotated by what they do, and take no user or company", async () => {
		const { result } = await rpcAs(rep(), "tools/list", {});
		const tool = (name: string) => result.tools.find((t: { name: string }) => t.name === name);
		expect(tool("view_draft").annotations).toMatchObject({ readOnlyHint: true });
		expect(tool("add_to_draft").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
		expect(tool("clear_draft").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
		expect(tool("submit_draft").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
		for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) expect(JSON.stringify(tool(name).inputSchema)).not.toMatch(/orgId|org_id|userId|user_id/);
	});

	it("builds one draft over several calls, adding to a product's line", async () => {
		const who = rep();
		await callToolAs(who, "add_to_draft", { customer: email, items: [{ product, quantity: 10 }] });
		const second = await callToolAs(who, "add_to_draft", { items: [{ product: product.toUpperCase(), quantity: 5 }] });
		expect(second.content[0]!.text).toContain("now 15 (was 10, added 5)");
		expect(await view(who)).toEqual({ customer: email, items: [{ product, quantity: 15 }], status: "open" });
	});

	it("keeps both lines when two adds arrive together", async () => {
		const who = rep();
		await Promise.all([callToolAs(who, "add_to_draft", { items: [{ product, quantity: 1 }] }), callToolAs(who, "add_to_draft", { items: [{ product: other, quantity: 2 }] })]);
		expect((await view(who)).items).toHaveLength(2);
	});

	it("refuses a second customer, and keeps each user's draft apart", async () => {
		const who = rep();
		await callToolAs(who, "add_to_draft", { customer: email, items: [{ product, quantity: 1 }] });
		expect((await callToolAs(who, "add_to_draft", { customer: "someone@else.example" })).isError).toBe(true);
		expect((await view(rep())).items).toEqual([]);
	});

	it("submits once, saves the order and only then clears the draft", async () => {
		const who = rep();
		await callToolAs(who, "add_to_draft", { customer: email, items: [{ product, quantity: 3 }] });
		const before = await orders();
		const results = await Promise.all([callToolAs(who, "submit_draft"), callToolAs(who, "submit_draft")]);
		expect(results.filter((r) => !r.isError)).toHaveLength(1);
		expect(await orders()).toBe(before + 1);
		expect((await view(who)).items).toEqual([]);
	});

	it("keeps the draft, open again, when the order is rejected", async () => {
		const who = rep();
		await callToolAs(who, "add_to_draft", { customer: email, items: [{ product: "No Such Thing", quantity: 1 }] });
		const before = await orders();
		const result = await callToolAs(who, "submit_draft");
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("The draft is kept");
		expect(await orders()).toBe(before);
		expect(await view(who)).toMatchObject({ status: "open", items: [{ product: "No Such Thing", quantity: 1 }] });
	});

	it("needs a customer and a product before it can be submitted", async () => {
		const who = rep();
		expect((await callToolAs(who, "submit_draft")).isError).toBe(true);
		await callToolAs(who, "add_to_draft", { items: [{ product, quantity: 1 }] });
		expect((await callToolAs(who, "submit_draft")).content[0]!.text).toContain("no customer");
	});

	it("locks a draft whose save never reported back, until it is cleared", async () => {
		const who = rep();
		await callToolAs(who, "add_to_draft", { customer: email, items: [{ product, quantity: 1 }] });
		const state = userStateFor(who);
		await state.beginSubmit();
		expect((await callToolAs(who, "add_to_draft", { items: [{ product, quantity: 1 }] })).isError).toBe(true);
		expect((await callToolAs(who, "clear_draft")).isError).toBe(true);
		// Time passes and nothing reports back.
		await runInDurableObject(state, (_object, storage) => {
			const draft = storage.storage.kv.get<Draft>("draft")!;
			storage.storage.kv.put("draft", { ...draft, submission: { ...draft.submission!, startedAt: Date.now() - SUBMIT_TIMEOUT_MS - 1 } });
		});
		expect((await view(who)).status).toBe("unknown");
		expect((await callToolAs(who, "submit_draft")).content[0]!.text).toContain("list_orders");
		expect((await callToolAs(who, "clear_draft")).isError).toBeFalsy();
		expect((await view(who)).items).toEqual([]);
	});
});
