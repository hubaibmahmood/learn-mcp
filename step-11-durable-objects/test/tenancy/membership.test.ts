import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authorize, callMcp, callTool, connectTo, continueFlow, orgOf, setActive, signUp, tokenFrom, type Person } from "./connect";
import { buildWorld, leaks, type World } from "./world";

// SWITCHING TO A COMPANY THE PERSON DOESN'T BELONG TO, AND ACCESS AFTER REMOVAL. These go through the real sign-in
// (Better Auth) and the real /mcp endpoint, with real tokens: the company in a token is chosen when the person connects,
// and the person's membership is checked again on every call.

let world: World;
beforeAll(async () => {
	world = await buildWorld();
});

const allTools = async (token: string) => ((await callMcp(token, "tools/list")).result.tools as { name: string }[]).map((t) => t.name);
const honestArgs: Record<string, Record<string, unknown>> = {
	list_orders: { limit: 3 },
	get_sales_summary: { group_by: "month" },
	describe_schema: {},
	answer_business_question: { question: "average_order_value" },
	compare_designs: { question: "best_customers" },
	open_order_form: {},
	create_order: { customer: "nobody@example.com", items: [{ product: "nothing", quantity: 1 }] },
	list_company_members: {},
	whoami: {},
	list_my_companies: {},
	get_company_settings: {},
	update_company_settings: { currency: "EUR" },
	update_company_playbook: { salesTargets: "Reach 100000 a month" },
	invite_member: { email: "someone@example.com" },
	remove_member: { email: "someone@example.com" },
	search_sales_policy: { question: "what discount can a new customer get" },
	find_products: { query: "mouse" },
	add_policy_document: { title: "Discounts", text: "1. A new rule." },
	add_to_draft: { items: [{ product: "nothing", quantity: 1 }] },
	view_draft: {},
	clear_draft: {},
	submit_draft: {},
};

describe("a token speaks for one company only", () => {
	it("carries the company that was chosen, and nothing a request adds can change it", async () => {
		expect(orgOf(world.a.token)).toBe(world.a.orgId);
		expect(orgOf(world.b.token)).toBe(world.b.orgId);
		expect(world.a.orgId).not.toBe(world.b.orgId);

		const smuggled: { headers?: Record<string, string>; query?: string }[] = [
			{ headers: { "x-org-id": world.b.orgId, "x-organization-id": world.b.orgId, "x-tenant-id": world.b.orgId, "x-company": world.b.orgId, "org-id": world.b.orgId } },
			{ query: `org_id=${world.b.orgId}&organizationId=${world.b.orgId}&tenant=${world.b.orgId}` },
			{ headers: { cookie: world.b.person.cookie, "x-user-id": world.b.person.userId } },
		];
		for (const extra of smuggled) {
			const who = await callTool(world.a.token, "whoami", {}, extra);
			expect(who.result?.structuredContent, JSON.stringify(extra).slice(0, 80)).toEqual({ userId: world.a.person.userId, orgId: world.a.orgId, role: "admin" });
			const orders = await callTool(world.a.token, "list_orders", { limit: 25 }, extra);
			expect(leaks(orders.text, world.b)).toEqual([]);
			expect(orders.text).toContain(world.a.secrets.orderNo);
		}
	});

	it("refuses a token that was never signed by this server, and a token with another company written into it", async () => {
		const [header, payload, signature] = world.a.token.split(".") as [string, string, string];
		const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
		const forged = btoa(JSON.stringify({ ...claims, org_id: world.b.orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const reply = await callTool(`${header}.${forged}.${signature}`, "list_orders", { limit: 5 });
		expect(reply.status).toBe(401);
		expect(leaks(reply.text, world.b)).toEqual([]);
		for (const token of ["", "garbage", `${header}.${payload}.`, `${header}.e30.${signature}`]) {
			expect((await callTool(token, "whoami")).status, token).toBe(401);
		}
	});
});

describe("switching to a company the person doesn't belong to", () => {
	it("is refused when the person asks the session to switch", async () => {
		const ann = world.a.person;
		const res = await setActive(ann.cookie, world.b.orgId);
		expect(res.status).not.toBe(200);
		// Still on their own company: a token minted now speaks for A.
		const { query, verifier } = await authorize(ann.cookie, world.a.clientId);
		expect((await setActive(ann.cookie, world.a.orgId)).status).toBe(200);
		const token = await tokenFrom(ann.cookie, world.a.clientId, verifier, await continueFlow(ann.cookie, query));
		expect(orgOf(token!)).toBe(world.a.orgId);
	});

	it("is refused even when the session itself is tampered with, because the connection is only completed for a real member", async () => {
		const mallory = await signUp("mallory@example.com");
		const { query, verifier } = await authorize(mallory.cookie, world.a.clientId);
		// Pretend a bug put company B on Mallory's session without her being a member.
		await env.DB.prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ?").bind(world.b.orgId, mallory.userId).run();
		const cont = await continueFlow(mallory.cookie, query);
		const body = await cont.clone().text();
		expect(body).not.toContain("code=");
		expect(await tokenFrom(mallory.cookie, world.a.clientId, verifier, cont)).toBeNull();
	});

	it("gives a person with two companies a token for the one they pick, never for both", async () => {
		const dana = await signUp("dana.two@example.com");
		await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), world.a.orgId, dana.userId, Date.now()).run();
		const own = await connectTo(dana, world.a.clientId, dana.personalOrgId);
		const shared = await connectTo(dana, world.a.clientId, world.a.orgId);
		expect(orgOf(own)).toBe(dana.personalOrgId);
		expect(orgOf(shared)).toBe(world.a.orgId);
		expect((await callTool(own, "list_orders", { limit: 25 })).text).not.toContain(world.a.secrets.orderNo);
		const sharedReply = await callTool(shared, "list_orders", { limit: 25 });
		expect(sharedReply.text).toContain(world.a.secrets.orderNo);
		expect(leaks(sharedReply.text, world.b)).toEqual([]);
	});
});

describe("access after removal", () => {
	let erin: Person;
	let token: string;

	beforeAll(async () => {
		erin = await signUp("erin.member@example.com");
		await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), world.a.orgId, erin.userId, Date.now()).run();
		token = await connectTo(erin, world.a.clientId, world.a.orgId);
	});

	it("works while she is a member: she reads company A's data as a member, and is refused the admin tool", async () => {
		const orders = await callTool(token, "list_orders", { limit: 5 });
		expect(orders.text).toContain(world.a.secrets.orderNo);
		const members = await callTool(token, "list_company_members");
		expect(members.result?.isError).toBe(true);
		expect(members.text).toContain("403 Forbidden");
	});

	it("her colleague's page cursor is refused, in her own company, and hers is refused for the colleague", async () => {
		const mine = await callTool(token, "list_orders", { limit: 1 });
		const hers = mine.result?.structuredContent?.nextCursor as string;
		const admins = await callTool(world.a.token, "list_orders", { limit: 1 });
		const theirs = admins.result?.structuredContent?.nextCursor as string;
		expect(hers).toEqual(expect.any(String));
		expect(theirs).toEqual(expect.any(String));
		expect((await callTool(token, "list_orders", { limit: 5, cursor: theirs })).result?.isError).toBe(true);
		expect((await callTool(world.a.token, "list_orders", { limit: 5, cursor: hers })).result?.isError).toBe(true);
		expect((await callTool(token, "list_orders", { limit: 5, cursor: hers })).result?.isError).toBeUndefined();
	});

	it("is refused on every tool, in every way, the moment she is removed, though her token is still valid", async () => {
		const tools = await allTools(token);
		expect(tools.sort()).toEqual(Object.keys(honestArgs).sort());
		await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(erin.userId, world.a.orgId).run();
		for (const tool of tools) {
			const reply = await callTool(token, tool, honestArgs[tool]);
			expect(reply.status, tool).toBe(403);
			expect(reply.text, tool).toContain("no longer a member");
			expect(leaks(reply.text, world.a), tool).toEqual([]);
		}
		// Not only tools: the other methods of the server are refused too.
		for (const method of ["tools/list", "resources/list", "prompts/list"]) expect((await callMcp(token, method)).status, method).toBe(403);
	});

	it("can't get back in by connecting again, or by asking the session to switch to the company she left", async () => {
		expect((await setActive(erin.cookie, world.a.orgId)).status).not.toBe(200);
		const { query, verifier } = await authorize(erin.cookie, world.a.clientId);
		await env.DB.prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ?").bind(world.a.orgId, erin.userId).run();
		expect(await tokenFrom(erin.cookie, world.a.clientId, verifier, await continueFlow(erin.cookie, query))).toBeNull();
	});

	it("does not touch anyone else: company A's admin and company B's admin still work", async () => {
		expect((await callTool(world.a.token, "list_orders", { limit: 3 })).status).toBe(200);
		expect((await callTool(world.b.token, "list_orders", { limit: 3 })).status).toBe(200);
	});

	it("a removed person's old token can't be used to read the other company either", async () => {
		for (const tool of Object.keys(honestArgs)) {
			const reply = await callTool(token, tool, { ...honestArgs[tool], org_id: world.b.orgId });
			expect(reply.status, tool).toBe(403);
			expect(leaks(reply.text, world.b), tool).toEqual([]);
		}
	});
});

describe("a demoted admin", () => {
	it("is refused the admin tool on the next call with the same token, then allowed again when re-promoted", async () => {
		const frank = await signUp("frank.admin@example.com");
		await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)").bind(crypto.randomUUID(), world.a.orgId, frank.userId, Date.now()).run();
		const token = await connectTo(frank, world.a.clientId, world.a.orgId);
		expect((await callTool(token, "list_company_members")).result?.isError).toBeUndefined();
		await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(frank.userId, world.a.orgId).run();
		const refused = await callTool(token, "list_company_members");
		expect(refused.result?.isError).toBe(true);
		expect(refused.text).toContain("403 Forbidden");
		await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(frank.userId, world.a.orgId).run();
		expect((await callTool(token, "list_company_members")).result?.isError).toBeUndefined();
	});

	it("an admin of company A is not an admin of company B", async () => {
		const reply = await callTool(world.a.token, "list_company_members");
		expect(reply.result?.isError).toBeUndefined();
		expect(reply.text).toContain(world.a.person.email);
		expect(leaks(reply.text, world.b)).toEqual([]);
	});
});
