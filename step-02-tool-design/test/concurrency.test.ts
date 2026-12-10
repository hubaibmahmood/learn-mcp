import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Sends one tools/call request and returns the JSON-RPC result.
async function callTool(name: string, args: Record<string, unknown>, id: number) {
	const response = await SELF.fetch("https://example.com/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
	});
	expect(response.status).toBe(200);
	// The reply is a server-sent event: "event: message" then "data: {json-rpc}".
	const text = await response.text();
	const data = text.split("\n").find((line) => line.startsWith("data: "));
	const message = JSON.parse(data!.slice("data: ".length));
	expect(message.id).toBe(id);
	return message.result;
}

describe("notes tools", () => {
	it("creates, reads, lists and deletes a note", async () => {
		const created = await callTool("create_note", { title: "Call Ali", body: "Wants a price list on Friday", category: "client" }, 1);
		const id = created.structuredContent.id as string;
		expect(id).toMatch(/^note_[0-9a-f]{12}$/);

		const got = await callTool("get_note", { id }, 2);
		expect(got.structuredContent.body).toBe("Wants a price list on Friday");

		const listed = await callTool("list_notes", {}, 3);
		expect(listed.structuredContent.notes.some((n: { id: string }) => n.id === id)).toBe(true);

		const deleted = await callTool("delete_note", { id }, 4);
		expect(deleted.structuredContent.deleted).toBe(true);

		const gone = await callTool("get_note", { id }, 5);
		expect(gone.isError).toBe(true);
		expect(gone.content[0].text).toContain("list_notes");
	});

	it("rejects a malformed ID", async () => {
		const result = await callTool("get_note", { id: "nope" }, 6);
		expect(result.isError).toBe(true);
	});

	it("stores 20 concurrent notes, each readable with its own text", async () => {
		const bodies = Array.from({ length: 20 }, (_, i) => `Body number ${i + 1} end`);
		const created = await Promise.all(bodies.map((body, i) => callTool("create_note", { title: `T${i + 1}`, body }, 100 + i)));
		const ids = created.map((c) => c.structuredContent.id as string);
		expect(new Set(ids).size).toBe(20);
		const read = await Promise.all(ids.map((id, i) => callTool("get_note", { id }, 200 + i)));
		read.forEach((r, i) => expect(r.structuredContent.body).toBe(bodies[i]));
	});
});
