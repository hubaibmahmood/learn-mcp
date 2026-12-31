import { beforeAll, describe, expect, it } from "vitest";
import { getMemberRole } from "../src/membership";
import { getTenant, resolveTenant, tenantEnvelopeSchema, tenantKey, tenantObjectName, toEnvelope, type Placement, type Tenant } from "../src/tenant";
import { seedCompany } from "./db-helpers";
import { callToolAs, env, migrationStatements, rpcAs, tenantFor, type Caller } from "./helpers";

// The tenant context: who is calling and for which company, resolved once per request (src/tenant.ts).
// resolveTenant is run against the real D1 member table, so a removal or a demotion is a real change of rows.

const NOW = Date.now();
const SHARED: Placement = { tier: "shared", databaseBinding: null };
const DEDICATED: Placement = { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" };
const lookups = (placement: Placement = SHARED) => ({ getRole: (userId: string, orgId: string) => getMemberRole(env.DB, userId, orgId), getPlacement: async () => placement });
const claimsFor = (userId: string, orgId: string) => ({ sub: userId, org_id: orgId });

async function addMember(userId: string, orgId: string, role: "admin" | "member") {
	await env.DB.prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').bind(userId, userId, `${userId}@example.com`, NOW, NOW).run();
	await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, orgId, orgId, NOW).run();
	await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`m_${userId}_${orgId}`, orgId, userId, role, NOW).run();
}

async function resolved(userId: string, orgId: string, placement: Placement = SHARED): Promise<Tenant | { refusal: string; status: number }> {
	const result = await resolveTenant(lookups(placement), claimsFor(userId, orgId), "req-1");
	return result.ok ? result.tenant : { refusal: result.message, status: result.status };
}

beforeAll(async () => {
	for (const statement of migrationStatements) await env.DB.prepare(statement).run();
});

describe("resolveTenant", () => {
	it("builds { orgId, userId, role, tier, requestId } from the token's subject and company plus the live role", async () => {
		await addMember("user_ann", "org_acme", "admin");
		expect(await resolved("user_ann", "org_acme")).toEqual({ userId: "user_ann", orgId: "org_acme", role: "admin", tier: "shared", databaseBinding: null, requestId: "req-1" });
		expect(await resolved("user_ann", "org_acme", DEDICATED)).toMatchObject({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
	});

	it("refuses a token with no company or no subject", async () => {
		for (const claims of [{ sub: "user_ann" }, { org_id: "org_acme" }, { sub: "", org_id: "org_acme" }, { sub: 7, org_id: {} }]) {
			const result = await resolveTenant(lookups(), claims, "req-1");
			expect(result).toMatchObject({ ok: false, status: 403 });
		}
	});

	it("ignores a role or tier carried by the token: the database decides", async () => {
		await addMember("user_ben", "org_acme", "member");
		const result = await resolveTenant(lookups(), { sub: "user_ben", org_id: "org_acme", role: "admin", tier: "dedicated", databaseBinding: "HYPERDRIVE_X" } as never, "req-1");
		expect(result).toMatchObject({ ok: true, tenant: { role: "member", tier: "shared", databaseBinding: null } });
	});

	it("refuses a person who was never in the company named by their token", async () => {
		await addMember("user_cat", "org_other", "admin");
		expect(await resolved("user_cat", "org_acme")).toMatchObject({ status: 403, refusal: expect.stringContaining("no longer a member") });
	});

	it("a removed member's token stops working on the very next request, though the token itself is still valid", async () => {
		await addMember("user_dan", "org_acme", "member");
		expect(await resolved("user_dan", "org_acme")).toMatchObject({ role: "member" });
		await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind("user_dan", "org_acme").run();
		expect(await resolved("user_dan", "org_acme")).toEqual({ status: 403, refusal: "You are no longer a member of this company." });
	});

	it("a demoted admin is a member on the next request and is refused the admin tool", async () => {
		await addMember("user_eve", "org_acme", "admin");
		const before = (await resolved("user_eve", "org_acme")) as Tenant;
		expect(before.role).toBe("admin");
		expect((await callToolAs(before, "list_company_members")).isError).toBeUndefined();

		await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind("user_eve", "org_acme").run();
		const after = (await resolved("user_eve", "org_acme")) as Tenant;
		expect(after.role).toBe("member");
		const refused = await callToolAs(after, "list_company_members");
		expect(refused.isError).toBe(true);
		expect(refused.content[0]!.text).toContain("403 Forbidden");
	});

	it("refuses with 503 when the tier can't be looked up, and builds no tenant", async () => {
		await addMember("user_fay", "org_acme", "member");
		const failing = { getRole: lookups().getRole, getPlacement: async (): Promise<Placement> => { throw new Error("password=hunter2 refused"); } };
		const result = await resolveTenant(failing, claimsFor("user_fay", "org_acme"), "req-1");
		expect(result).toMatchObject({ ok: false, status: 503 });
		expect(JSON.stringify(result)).not.toContain("hunter2");
	});
});

describe("an inconsistent placement", () => {
	it("is refused with a 503, never served from the shared database", async () => {
		await addMember("user_gus", "org_acme", "member");
		for (const placement of [{ tier: "dedicated", databaseBinding: null }, { tier: "shared", databaseBinding: "HYPERDRIVE_ENTERPRISE" }] as unknown as Placement[]) {
			expect(await resolved("user_gus", "org_acme", placement)).toMatchObject({ status: 503 });
		}
	});
});

describe("getTenant", () => {
	it("returns the tenant the sign-in check put on the request, and refuses a request without one", () => {
		const tenant = tenantFor({ userId: "user_x", orgId: "org_x", role: "member" });
		expect(getTenant({ http: { authInfo: { extra: { tenant } } } })).toEqual(tenant);
		expect(() => getTenant({})).toThrow("No signed-in tenant");
		expect(() => getTenant({ http: { authInfo: { extra: { tenant: { ...tenant, tier: "gold" } } } } })).toThrow();
		// A dedicated tenant with no database, or a shared one with a database, is not a tenant.
		expect(() => getTenant({ http: { authInfo: { extra: { tenant: { ...tenant, tier: "dedicated", databaseBinding: null } } } } })).toThrow();
		// The old shape (a caller with no tier or request id) is not good enough any more.
		expect(() => getTenant({ http: { authInfo: { extra: { tenant: { userId: "u", orgId: "o", role: "admin" } } } } })).toThrow();
	});
});

describe("no tool takes a company or a user as input", () => {
	it("no tool's input schema has a property named for a company, tenant, organization or user", async () => {
		const listed = await rpcAs({ userId: "user_x", orgId: "org_x", role: "admin" }, "tools/list", {});
		const tools = listed.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
		expect(tools.length).toBeGreaterThanOrEqual(8);
		for (const tool of tools) {
			for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
				expect(property, `${tool.name}.${property}`).not.toMatch(/org|tenant|compan|user|member/i);
			}
		}
	});

	it("an argument that names another company changes nothing: the answer is the caller's own company's", async () => {
		const a: Caller = { userId: "user_a", orgId: "org_tenant_a", role: "member" };
		const b: Caller = { userId: "user_b", orgId: "org_tenant_b", role: "member" };
		await seedCompany(a.orgId); // company B has no data at all
		const aOwn = await callToolAs(a, "list_orders", { limit: 3 });
		expect(aOwn.isError).toBeUndefined();

		// The cursor inside an answer is sealed with the time, so two answers differ in it; everything else must be identical.
		const sameButCursor = (r: Awaited<ReturnType<typeof callToolAs>>) => ({ isError: r.isError, orders: r.structuredContent?.orders });
		for (const sneaky of [{ org_id: a.orgId }, { orgId: a.orgId }, { tenant: a.orgId }, { company: a.orgId }, { user_id: a.userId }]) {
			const bOwn = await callToolAs(b, "list_orders", { limit: 3 });
			const bSneaky = await callToolAs(b, "list_orders", { limit: 3, ...sneaky });
			// Either the extra key is ignored or the call is refused; either way B never sees A's rows.
			expect(JSON.stringify(bSneaky)).not.toEqual(JSON.stringify(aOwn));
			if (!bSneaky.isError) expect(sameButCursor(bSneaky)).toEqual(sameButCursor(bOwn));
		}
		// And A asking for B changes nothing about A's own answer.
		const aSneaky = await callToolAs(a, "list_orders", { limit: 3, org_id: b.orgId });
		if (!aSneaky.isError) expect(sameButCursor(aSneaky)).toEqual(sameButCursor(aOwn));
		expect(JSON.stringify(aSneaky)).not.toContain(b.orgId);
	});
});

describe("tenantKey and tenantObjectName", () => {
	const ctx = { orgId: "org_acme" };

	it("start every key and name with the company", () => {
		expect(tenantKey(ctx, "settings")).toBe("org:org_acme:settings");
		expect(tenantKey(ctx, "settings", "currency")).toBe("org:org_acme:settings:currency");
		expect(tenantObjectName(ctx)).toBe("org:org_acme");
		expect(tenantObjectName(ctx, "user_ann")).toBe("org:org_acme:user_ann");
	});

	it("give two companies two different keys for the same thing", () => {
		expect(tenantKey({ orgId: "org_a" }, "settings")).not.toBe(tenantKey({ orgId: "org_b" }, "settings"));
	});

	it("refuse a key with no part, an empty part, or a part that could fake another company's prefix", () => {
		expect(() => tenantKey(ctx)).toThrow();
		expect(() => tenantKey(ctx, "")).toThrow();
		expect(() => tenantKey(ctx, "a:b")).toThrow();
		expect(() => tenantKey(ctx, "org:org_other:settings")).toThrow();
		expect(() => tenantKey(ctx, "has space")).toThrow();
		expect(() => tenantObjectName(ctx, "x/y")).toThrow();
	});

	it("refuse a company id that could break the separator", () => {
		expect(() => tenantKey({ orgId: "org_a:settings" }, "x")).toThrow();
		expect(() => tenantKey({ orgId: "" }, "x")).toThrow();
		expect(() => tenantObjectName({ orgId: "a b" })).toThrow();
	});
});

describe("TenantEnvelope", () => {
	it("carries the company, the person and the request, and nothing about role or tier", () => {
		const tenant = tenantFor({ userId: "user_ann", orgId: "org_acme", role: "admin", tier: "dedicated" });
		const envelope = toEnvelope(tenant);
		expect(envelope).toEqual({ orgId: "org_acme", userId: "user_ann", requestId: "test-user_ann" });
		expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
	});

	it("survives a round trip through JSON and is checked on the way back in", () => {
		const envelope = toEnvelope({ orgId: "org_acme", userId: "user_ann", requestId: "req-9" });
		expect(tenantEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
		expect(tenantEnvelopeSchema.safeParse({ orgId: "org_acme", userId: "user_ann" }).success).toBe(false);
		expect(tenantEnvelopeSchema.safeParse({ orgId: "", userId: "u", requestId: "r" }).success).toBe(false);
	});
});
