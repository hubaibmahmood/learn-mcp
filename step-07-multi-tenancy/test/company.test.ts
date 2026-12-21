import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, callTool, connectTo, orgOf, signUp, type Person } from "./tenancy/connect";
import { buildWorld, type World } from "./tenancy/world";

// Instruction 5: company settings (Neon + KV cache), invitations, removal and switching. Company A is on the shared tier, B on its own database.

const settingsKey = (orgId: string) => `org:${orgId}:settings`;
const accept = (cookie: string | null, invitationId: string, origin = BASE) =>
	SELF.fetch(`${BASE}/accept-invitation`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
		body: JSON.stringify({ invitationId }),
	});
const idOf = (link: string) => new URL(link).searchParams.get("id")!;
const refused = (r: { result?: any; error?: any }) => Boolean(r.error || r.result?.isError);
const memberCount = async (orgId: string, userId: string) =>
	(await env.DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).first<{ n: number }>())!.n;

let world: World;
beforeAll(async () => {
	world = await buildWorld();
});

describe("company settings", () => {
	it("starts with defaults, caches the read, and clears the cache on update", async () => {
		const { a } = world;
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent).toEqual({ currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 0 });
		expect(await env.SETTINGS_CACHE.get(settingsKey(a.orgId))).not.toBeNull();
		const updated = await callTool(a.token, "update_company_settings", { currency: "EUR", salesThreshold: 5000 });
		expect(updated.result.isError).toBeFalsy();
		expect(await env.SETTINGS_CACHE.get(settingsKey(a.orgId))).toBeNull();
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent).toEqual({ currency: "EUR", fiscalYearStartMonth: 1, salesThreshold: 5000 });
		// A change to one field leaves the others alone.
		await callTool(a.token, "update_company_settings", { fiscalYearStartMonth: 4 });
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent).toEqual({ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 });
	});

	it("keeps each company's settings and cache entry apart (A shared, B dedicated)", async () => {
		const { a, b } = world;
		expect((await callTool(b.token, "get_company_settings")).result.structuredContent.currency).toBe("USD");
		await callTool(b.token, "update_company_settings", { currency: "GBP" });
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent.currency).toBe("EUR");
		expect((await callTool(b.token, "get_company_settings")).result.structuredContent.currency).toBe("GBP");
		expect(settingsKey(a.orgId)).not.toBe(settingsKey(b.orgId));
		expect(JSON.parse((await env.SETTINGS_CACHE.get(settingsKey(b.orgId)))!).currency).toBe("GBP");
	});

	it("refuses bad values and an empty update, and changes nothing", async () => {
		const { a } = world;
		for (const args of [{ currency: "euro" }, { currency: "eur" }, { fiscalYearStartMonth: 13 }, { fiscalYearStartMonth: 0 }, { salesThreshold: -1 }, {}]) {
			expect(refused(await callTool(a.token, "update_company_settings", args)), JSON.stringify(args)).toBe(true);
		}
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent).toEqual({ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 });
	});
});

describe("invitations, members and removal", () => {
	let ben: Person, cara: Person;
	let benToken: string;

	beforeAll(async () => {
		ben = await signUp("ben.member@example.com");
		cara = await signUp("cara.other@example.com");
	});

	it("an admin invites, and the invitation is for one address only", async () => {
		const { a } = world;
		const invite = await callTool(a.token, "invite_member", { email: "Ben.Member@Example.com" });
		expect(invite.result.isError).toBeFalsy();
		const link = invite.result.structuredContent.link as string;
		expect(link).toContain(`${BASE}/accept-invitation?id=`);
		const id = idOf(link);

		// Not signed in, a page that is not ours, and someone else's account: all refused, and nobody joined.
		expect((await accept(null, id)).status).toBe(401);
		expect((await accept(ben.cookie, id, "https://evil.example")).status).toBe(403);
		expect((await accept(cara.cookie, id)).status).toBe(403);
		expect(await memberCount(a.orgId, cara.userId)).toBe(0);
		expect(await memberCount(a.orgId, ben.userId)).toBe(0);
		// A guessed id gets nothing.
		expect((await accept(ben.cookie, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).status).toBe(404);
		expect((await accept(ben.cookie, "x")).status).toBe(400);

		// The right person joins, as a member, once.
		const joined = await accept(ben.cookie, id);
		expect(joined.status).toBe(200);
		expect(await joined.json()).toMatchObject({ role: "member" });
		expect(await memberCount(a.orgId, ben.userId)).toBe(1);
		expect((await accept(ben.cookie, id)).status).toBe(410);
	});

	it("a member can read the settings and the company list, and is refused everything an admin does", async () => {
		const { a } = world;
		benToken = await connectTo(ben, a.clientId, a.orgId);
		expect((await callTool(benToken, "whoami")).result.structuredContent).toMatchObject({ orgId: a.orgId, role: "member" });
		expect((await callTool(benToken, "get_company_settings")).result.structuredContent.currency).toBe("EUR");
		const mine = (await callTool(benToken, "list_my_companies")).result;
		expect(mine.structuredContent.companies).toHaveLength(2);
		expect(mine.structuredContent.companies.find((c: any) => c.current)).toMatchObject({ orgId: a.orgId, role: "member" });
		expect(mine.content[0].text).toMatch(/disconnect and reconnect/i);

		for (const [name, args] of [
			["update_company_settings", { currency: "JPY" }],
			["invite_member", { email: "someone@example.com" }],
			["remove_member", { email: "ann.admin@example.com" }],
			["list_company_members", {}],
		] as const) {
			const r = await callTool(benToken, name, args);
			expect(r.result?.isError, name).toBe(true);
			expect(r.result.content[0].text, name).toMatch(/403 Forbidden/);
		}
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent.currency).toBe("EUR");
		expect(await memberCount(a.orgId, world.a.person.userId)).toBe(1);
		const members = (await callTool(a.token, "list_company_members")).result.structuredContent.members as { email: string; role: string }[];
		expect(members.find((m) => m.email === "ben.member@example.com")?.role).toBe("member");
	});

	it("a person in two companies can connect to each in turn, twice over", async () => {
		const { a } = world;
		for (let round = 0; round < 2; round++) {
			expect(orgOf(await connectTo(ben, a.clientId, ben.personalOrgId))).toBe(ben.personalOrgId);
			const token = await connectTo(ben, a.clientId, a.orgId);
			expect(orgOf(token)).toBe(a.orgId);
			expect((await callTool(token, "whoami")).result.structuredContent.orgId).toBe(a.orgId);
		}
		// Their own company still has them as its admin.
		const own = await connectTo(ben, a.clientId, ben.personalOrgId);
		expect((await callTool(own, "whoami")).result.structuredContent).toMatchObject({ orgId: ben.personalOrgId, role: "admin" });
	});

	it("will not invite someone who is already in, a second invitation replaces the first, and an expired one is refused", async () => {
		const { a } = world;
		expect(refused(await callTool(a.token, "invite_member", { email: "ben.member@example.com" }))).toBe(true);
		const first = idOf((await callTool(a.token, "invite_member", { email: "dana@example.com" })).result.structuredContent.link);
		const second = idOf((await callTool(a.token, "invite_member", { email: "dana@example.com" })).result.structuredContent.link);
		expect(second).not.toBe(first);
		const dana = await signUp("dana@example.com");
		expect((await accept(dana.cookie, first)).status).toBe(410);
		await env.DB.prepare("UPDATE invitation SET expiresAt = ? WHERE id = ?").bind(new Date(Date.now() - 60_000).toISOString(), second).run();
		expect((await accept(dana.cookie, second)).status).toBe(410);
		expect(await memberCount(a.orgId, dana.userId)).toBe(0);
	});

	it("an invited admin can then change settings", async () => {
		const { a } = world;
		const erin = await signUp("erin@example.com");
		const id = idOf((await callTool(a.token, "invite_member", { email: "erin@example.com", role: "admin" })).result.structuredContent.link);
		expect((await accept(erin.cookie, id)).status).toBe(200);
		const token = await connectTo(erin, a.clientId, a.orgId);
		expect((await callTool(token, "update_company_settings", { salesThreshold: 6000 })).result.isError).toBeFalsy();
		expect((await callTool(a.token, "get_company_settings")).result.structuredContent.salesThreshold).toBe(6000);
	});

	it("removal: an admin cannot remove themselves or a stranger, and a removed member loses access on the next call", async () => {
		const { a, b } = world;
		expect(refused(await callTool(a.token, "remove_member", { email: "ann.admin@example.com" }))).toBe(true);
		expect(refused(await callTool(a.token, "remove_member", { email: "nobody@example.com" }))).toBe(true);
		// Company B's admin cannot remove A's member: he is not B's.
		expect(refused(await callTool(b.token, "remove_member", { email: "ben.member@example.com" }))).toBe(true);
		expect(await memberCount(a.orgId, ben.userId)).toBe(1);

		const removed = await callTool(a.token, "remove_member", { email: "BEN.member@example.com" });
		expect(removed.result.isError).toBeFalsy();
		expect(await memberCount(a.orgId, ben.userId)).toBe(0);
		// Same token, next call: refused. He cannot read settings, and cannot rejoin with the used link.
		const after = await callTool(benToken, "get_company_settings");
		expect(after.status).toBe(403);
		expect((await callTool(benToken, "whoami")).status).toBe(403);
		expect((await callTool(a.token, "list_company_members")).result.structuredContent.members.map((m: any) => m.email)).not.toContain("ben.member@example.com");
	});
});
