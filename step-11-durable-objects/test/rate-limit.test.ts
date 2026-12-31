import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { callToolAs, rpcAs, type Caller } from "./helpers";

// The per-user write limit: 20 write-tool calls in any 60 seconds, counted in the user's Durable Object.
let people = 0;
const rep = (orgId = "org_limit"): Caller => ({ userId: `user_limit_${++people}`, orgId, role: "admin" });
const stateOf = (who: Caller) => userStateFor(who);
const use = async (who: Caller, calls: number) => {
	for (let i = 0; i < calls; i++) await stateOf(who).takeWriteSlot();
};
// Pretends the counted calls happened `ms` earlier.
const age = (who: Caller, ms: number) =>
	runInDurableObject(stateOf(who), (_object, state) => {
		state.storage.kv.put("writes", state.storage.kv.get<number[]>("writes")!.map((at) => at - ms));
	});

describe("the write limit", () => {
	it("lets exactly 20 of 30 truly simultaneous calls through", async () => {
		const state = stateOf(rep());
		const slots = await Promise.all(Array.from({ length: 30 }, () => state.takeWriteSlot()));
		expect(slots.filter((s) => s.ok)).toHaveLength(WRITE_LIMIT);
		expect(slots.find((s) => !s.ok)).toMatchObject({ limit: 20, retryAfterSeconds: expect.any(Number) });
	});

	it("frees room as calls become a minute old, and refused calls don't delay that", async () => {
		const who = rep();
		await use(who, WRITE_LIMIT);
		await age(who, WRITE_WINDOW_MS - 10_000);
		const refused = await stateOf(who).takeWriteSlot();
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.retryAfterSeconds).toBeLessThanOrEqual(10);
		await use(who, 5);
		await age(who, 10_000);
		expect((await stateOf(who).takeWriteSlot()).ok).toBe(true);
	});

	it("applies to every write tool, and to no read tool", async () => {
		const who = rep();
		await use(who, WRITE_LIMIT);
		const { result } = await rpcAs(who, "tools/list", {});
		const writes = (result.tools as { name: string; annotations: { readOnlyHint: boolean } }[]).filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);
		expect(writes.sort()).toEqual(["add_policy_document", "add_to_draft", "clear_draft", "create_order", "invite_member", "remove_member", "submit_draft", "update_company_playbook", "update_company_settings"]);
		// Arguments that pass each tool's input schema, so the call reaches the limit check.
		const args: Record<string, Record<string, unknown>> = {
			add_policy_document: { title: "Discounts", text: "1. A rule." },
			add_to_draft: { items: [{ product: "x", quantity: 1 }] },
			clear_draft: {},
			create_order: { customer: "nobody@example.com", items: [{ product: "x", quantity: 1 }] },
			invite_member: { email: "a@example.com" },
			remove_member: { email: "a@example.com" },
			submit_draft: {},
			update_company_playbook: { salesTargets: "x" },
			update_company_settings: { currency: "EUR" },
		};
		for (const tool of writes) {
			const reply = await callToolAs(who, tool, args[tool]);
			expect(reply.isError, tool).toBe(true);
			expect(reply.content[0]!.text, tool).toMatch(/^Rate limit: at most 20 changes a minute\. Nothing was done\. Try again in \d+ seconds\./);
		}
		expect((await callToolAs(who, "view_draft")).isError).toBeFalsy();
	});

	it("counts real tool calls, each user on their own", async () => {
		const who = rep();
		for (let i = 0; i < WRITE_LIMIT; i++) expect((await callToolAs(who, "clear_draft")).isError).toBeFalsy();
		expect((await callToolAs(who, "clear_draft")).isError).toBe(true);
		expect((await callToolAs(rep(), "clear_draft")).isError).toBeFalsy();
		// The same user id in another company has its own count.
		expect((await callToolAs({ ...who, orgId: "org_limit_2" }, "clear_draft")).isError).toBeFalsy();
	});
});
