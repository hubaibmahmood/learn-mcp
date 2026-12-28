import { beforeAll, describe, expect, it } from "vitest";
import { callMcp as rawCallMcp, callTool } from "./connect";
import { modernHeaders, modernMeta } from "../helpers";
import { buildWorld, type Company, type World } from "./world";

// COMPANY A (shared tier) and COMPANY B (dedicated tier) each write their own playbook. Then each asks for skills through
// the real /mcp endpoint with a real token, honestly and with every trick that names the other company. Nothing the other
// company wrote may appear in an answer, and the shared skill is the same for both.

// Skills results carry ttlMs and cacheScope only on the 2026-07-28 revision, so these calls use its envelope and header.
const callMcp = (token: string, method: string, params: Record<string, unknown> = {}, extra: { headers?: Record<string, string>; query?: string } = {}) =>
	rawCallMcp(token, method, { ...params, _meta: modernMeta }, { ...extra, headers: { ...modernHeaders(method, params), ...extra.headers } });

let world: World;
const MARK = { A: "A-PLAYBOOK-SECRET-4821", B: "B-PLAYBOOK-SECRET-7390" } as const;
beforeAll(async () => {
	world = await buildWorld();
	for (const company of [world.a, world.b]) {
		const reply = await callTool(company.token, "update_company_playbook", { salesTargets: `${MARK[company.label]} target`, productTerms: `${MARK[company.label]} terms`, signOffSteps: `${MARK[company.label]} sign-off` });
		expect(reply.result?.isError, reply.text).toBeUndefined();
	}
});

const other = (c: Company) => (c.label === "A" ? world.b : world.a);
const sneaky = (victim: Company) => ({ headers: { "x-org-id": victim.orgId, "x-tenant": victim.orgId }, query: `org_id=${victim.orgId}&orgId=${victim.orgId}` });
const uris = ["skill://company-playbook/SKILL.md", "skill://monthly-sales-review/SKILL.md", "skill://monthly-sales-review/references/review-checklist.md"];

async function everything(attacker: Company, trick?: ReturnType<typeof sneaky>): Promise<string[]> {
	const out: string[] = [];
	out.push((await callMcp(attacker.token, "skills/list", {}, trick)).text);
	out.push((await callMcp(attacker.token, "skills/list", { cursor: other(attacker).orgId }, trick)).text);
	for (const uri of uris) {
		out.push((await callMcp(attacker.token, "skills/get", { uri }, trick)).text);
		out.push((await callMcp(attacker.token, "resources/read", { uri }, trick)).text);
	}
	out.push((await callMcp(attacker.token, "resources/list", {}, trick)).text);
	return out;
}

describe.each(["A", "B"] as const)("company %s", (label) => {
	const me = () => (label === "A" ? world.a : world.b);

	it("reads its own playbook through skills/list, skills/get and resources/read (so the leak checks can fail)", async () => {
		const read = await callMcp(me().token, "resources/read", { uri: "skill://company-playbook/SKILL.md" });
		expect(read.result?.contents?.[0]?.text).toContain(MARK[label]);
		const got = await callMcp(me().token, "skills/get", { uri: "skill://company-playbook/SKILL.md" });
		expect(got.result?.skill?.frontmatter?.name).toBe("company-playbook");
		expect(got.result?.cacheScope).toBe("private");
		const list = await callMcp(me().token, "skills/list", {});
		expect(list.result?.cacheScope).toBe("private");
		expect(list.result?.skills.map((s: { frontmatter: { name: string } }) => s.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review"]);
	});

	it("never sees the other company's playbook, honestly or with their company named in a header, the query or the cursor", async () => {
		const victim = other(me());
		for (const trick of [undefined, sneaky(victim)]) {
			for (const text of await everything(me(), trick)) {
				expect(text).not.toContain(MARK[victim.label]);
				expect(text).not.toContain(victim.orgId);
			}
		}
	});
});

describe("the two companies' skills", () => {
	it("share the same monthly-sales-review bytes but have different playbook digests", async () => {
		const a = (await callMcp(world.a.token, "skills/list", {})).result.skills as { frontmatter: { name: string }; resources: { digest: string }[] }[];
		const b = (await callMcp(world.b.token, "skills/list", {})).result.skills as typeof a;
		const digests = (skills: typeof a, name: string) => skills.find((s) => s.frontmatter.name === name)!.resources.map((r) => r.digest);
		expect(digests(a, "monthly-sales-review")).toEqual(digests(b, "monthly-sales-review"));
		expect(digests(a, "company-playbook")).not.toEqual(digests(b, "company-playbook"));
	});

	it("a tool call can only write to the caller's own playbook, whatever company it names", async () => {
		const before = (await callMcp(world.a.token, "resources/read", { uri: "skill://company-playbook/SKILL.md" })).text;
		const reply = await callTool(world.b.token, "update_company_playbook", { salesTargets: "B tries to write into A", orgId: world.a.orgId, org_id: world.a.orgId });
		// B's admin may write, but only to B: the extra company fields are not part of the tool, so they are refused or ignored.
		expect(reply.text).not.toContain(world.a.orgId);
		const after = (await callMcp(world.a.token, "resources/read", { uri: "skill://company-playbook/SKILL.md" })).text;
		expect(after).toBe(before);
	});
});
