import { beforeAll, describe, expect, it } from "vitest";
import { migrationStatements } from "./helpers";
import type { Caller } from "../src/caller";
import { callToolAs, env } from "./helpers";

// Two people in one company, plus one person in another company.
const alice: Caller = { userId: "user_alice", orgId: "org_one", role: "admin" };
const bob: Caller = { userId: "user_bob", orgId: "org_one", role: "member" };
const carol: Caller = { userId: "user_carol", orgId: "org_two", role: "admin" };

beforeAll(async () => {
	for (const statement of migrationStatements) await env.DB.prepare(statement).run();
	const now = Date.now();
	for (const [id, name] of [["user_alice", "Alice"], ["user_bob", "Bob"], ["user_carol", "Carol"]] as const) {
		await env.DB.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').bind(id, name, `${name.toLowerCase()}@example.com`, now, now).run();
	}
	for (const [id, name] of [["org_one", "One"], ["org_two", "Two"]] as const) {
		await env.DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(id, name, id, now).run();
	}
	for (const [user, org, role] of [["user_alice", "org_one", "admin"], ["user_bob", "org_one", "member"], ["user_carol", "org_two", "admin"]] as const) {
		await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`m_${user}`, org, user, role, now).run();
	}
});

describe("list_company_members is admin only", () => {
	it("returns a clear 403 for a member", async () => {
		const result = await callToolAs(bob, "list_company_members");
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("403 Forbidden");
		expect(result.content[0]!.text).not.toContain("alice@example.com");
	});

	it("lists only the admin's own company", async () => {
		const result = await callToolAs(alice, "list_company_members");
		expect(result.isError).toBeUndefined();
		const members = result.structuredContent.members as { userId: string; role: string }[];
		expect(members.map((m) => [m.userId, m.role]).sort()).toEqual([["user_alice", "admin"], ["user_bob", "member"]]);
	});
});
