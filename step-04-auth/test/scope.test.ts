import { beforeAll, describe, expect, it } from "vitest";
import { migrationStatements } from "./helpers";
import type { Caller } from "../src/caller";
import { callToolAs, env, rpcAs } from "./helpers";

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

describe("notes belong to one user in one company", () => {
	it("stores a note under org:<orgId>:user:<userId>:note:<noteId>", async () => {
		const note = (await callToolAs(alice, "create_note", { title: "Alice's note", body: "private" })).structuredContent;
		const keys = await env.NOTES.list({ prefix: "org:org_one:user:user_alice:note:" });
		expect(keys.keys.map((k) => k.name)).toContain(`org:org_one:user:user_alice:note:${note.id}`);
	});

	it("does not let another user in the SAME company read, list or delete it", async () => {
		const note = (await callToolAs(alice, "create_note", { title: "Alice only", body: "secret plan" })).structuredContent;

		const read = await callToolAs(bob, "get_note", { id: note.id });
		expect(read.isError).toBe(true);
		expect(read.content[0]!.text).not.toContain("secret plan");

		const listed = await callToolAs(bob, "list_notes");
		expect(JSON.stringify(listed.structuredContent)).not.toContain(note.id);

		const deleted = await callToolAs(bob, "delete_note", { id: note.id });
		expect(deleted.isError).toBe(true);
		// ...and it is still there for Alice.
		expect((await callToolAs(alice, "get_note", { id: note.id })).structuredContent.body).toBe("secret plan");
	});

	it("does not let a user in ANOTHER company read or list it either", async () => {
		const note = (await callToolAs(alice, "create_note", { title: "Company one", body: "one's data" })).structuredContent;
		expect((await callToolAs(carol, "get_note", { id: note.id })).isError).toBe(true);
		expect(JSON.stringify((await callToolAs(carol, "list_notes")).structuredContent)).not.toContain(note.id);
	});

	it("also keeps note:// resources private", async () => {
		const note = (await callToolAs(alice, "create_note", { title: "Resource note", body: "res body" })).structuredContent;
		const own = await rpcAs(alice, "resources/read", { uri: `note://${note.id}` });
		expect(JSON.stringify(own.result)).toContain("res body");
		const other = await rpcAs(bob, "resources/read", { uri: `note://${note.id}` });
		expect(other.error).toBeDefined();
		expect(JSON.stringify(other)).not.toContain("res body");
		const list = await rpcAs(bob, "resources/list", {});
		expect(JSON.stringify(list.result)).not.toContain(note.id);
	});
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
