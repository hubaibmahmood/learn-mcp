import { env } from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { mcpHandler } from "../src/mcp";
import { authFor, TEST_CALLER } from "./helpers";
import { registerResources } from "../src/resources";
import { registerTools } from "../src/tools";
import { describe, expect, it } from "vitest";

// These tests exercise the tools, not sign-in, so they call the MCP handler directly.
// The sign-in check in front of /mcp is tested in auth.test.ts.
// They run as one made-up signed-in user (TEST_CALLER), as index.ts would after sign-in.
const mcpFetch = (url: string, init: RequestInit) => mcpHandler.fetch(new Request(url, init), { authInfo: authFor(TEST_CALLER) });

// Sends one tools/call request and returns the JSON-RPC result.
async function callTool(name: string, args: Record<string, unknown>, id: number) {
	const response = await mcpFetch("https://example.com/mcp", {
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

// Sends any JSON-RPC request and returns the whole message (result or error).
async function rpc(method: string, params: Record<string, unknown>, id: number) {
	const response = await mcpFetch("https://example.com/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const text = await response.text();
	const data = text.split("\n").find((line) => line.startsWith("data: "));
	return JSON.parse(data ? data.slice("data: ".length) : text);
}

describe("notes as resources", () => {
	it("lists a note, reads it back and reports a missing one", async () => {
		const created = await callTool("create_note", { title: "Resource test", body: "Read me as a resource", category: "idea" }, 10);
		const id = created.structuredContent.id as string;
		const uri = `note://${id}`;

		const listed = await rpc("resources/list", {}, 11);
		expect(listed.result.resources.some((r: { uri: string }) => r.uri === uri)).toBe(true);

		const read = await rpc("resources/read", { uri }, 12);
		expect(read.result.contents[0].text).toContain("Read me as a resource");

		await callTool("delete_note", { id }, 13);
		const missing = await rpc("resources/read", { uri }, 14);
		expect(missing.error).toBeDefined();
	});

	it("rejects a malformed note URI", async () => {
		const bad = await rpc("resources/read", { uri: "note://../secret" }, 15);
		expect(bad.error).toBeDefined();
	});
});

describe("summarize_notes prompt", () => {
	it("is listed and builds a message that names the notes tools", async () => {
		const listed = await rpc("prompts/list", {}, 20);
		expect(listed.result.prompts.some((p: { name: string }) => p.name === "summarize_notes")).toBe(true);

		const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, 21);
		const text = all.result.messages[0].content.text as string;
		expect(text).toContain("list_notes");
		expect(text).toContain("get_note");

		const todo = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "todo" } }, 22);
		expect(todo.result.messages[0].content.text).toContain("'todo'");
	});

	it("treats a blank tag as all notes and asks about an unknown one", async () => {
		const blank = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "" } }, 23);
		expect(blank.error).toBeUndefined();
		expect(blank.result.messages[0].content.text).toContain("all of my notes");

		const mixed = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: " Todo " } }, 24);
		expect(mixed.result.messages[0].content.text).toContain("'todo'");

		const unknown = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "secret" } }, 25);
		expect(unknown.error).toBeUndefined();
		expect(unknown.result.messages[0].content.text).toContain("Ask me which category");
	});
});

describe("paging and category filter", () => {
	it("pages resources/list with a cursor and shows every note", async () => {
		const ids = new Set<string>();
		for (let i = 0; i < 53; i++) {
			const n = await callTool("create_note", { title: `Note ${i}`, body: `Body ${i}`, category: i % 2 ? "todo" : "idea" }, 100 + i);
			ids.add(`note://${n.structuredContent.id}`);
		}
		const seen = new Set<string>();
		let cursor: string | undefined;
		let pages = 0;
		do {
			const res = await rpc("resources/list", cursor ? { cursor } : {}, 200 + pages);
			for (const r of res.result.resources as { uri: string }[]) seen.add(r.uri);
			cursor = res.result.nextCursor;
			pages++;
		} while (cursor && pages < 10);
		expect(pages).toBe(2);
		for (const uri of ids) expect(seen.has(uri)).toBe(true);

		const bad = await rpc("resources/list", { cursor: "not-a-cursor" }, 300);
		expect(bad.error).toBeDefined();
	});

	it("list_notes filters by category and pages through the matches", async () => {
		for (let i = 0; i < 5; i++) await callTool("create_note", { title: `Todo ${i}`, body: "x", category: "todo" }, 400 + i);
		for (let i = 0; i < 3; i++) await callTool("create_note", { title: `Idea ${i}`, body: "x", category: "idea" }, 410 + i);

		const first = await callTool("list_notes", { category: "todo", limit: 2 }, 420);
		expect(first.structuredContent.notes).toHaveLength(2);
		expect(first.structuredContent.notes.every((n: { category: string }) => n.category === "todo")).toBe(true);
		expect(first.structuredContent.nextCursor).toBeDefined();

		const titles = new Set<string>(first.structuredContent.notes.map((n: { title: string }) => n.title));
		let cursor: string | undefined = first.structuredContent.nextCursor;
		let guard = 0;
		while (cursor && guard++ < 40) {
			const next = await callTool("list_notes", { category: "todo", limit: 2, cursor }, 430 + guard);
			for (const n of next.structuredContent.notes) titles.add(n.title);
			cursor = next.structuredContent.nextCursor;
		}
		// Notes from earlier tests share this KV, so only look at the ones made here.
		expect([...titles].filter((t) => /^Todo \d$/.test(t)).sort()).toEqual(["Todo 0", "Todo 1", "Todo 2", "Todo 3", "Todo 4"]);

		const bad = await callTool("list_notes", { cursor: "nonsense" }, 450);
		expect(bad.isError).toBe(true);
	});
});

// A modern (2026-07-28) request needs the protocol envelope and the Mcp-Method header.
const META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
	"io.modelcontextprotocol/clientCapabilities": {},
};

describe("list-changed notification", () => {
	// create_note and delete_note must tell the server that the note list changed.
	// A fake callback stands in for handler.notify.resourcesChanged().
	it("create_note and delete_note call onNotesChanged", async () => {
		let calls = 0;
		const handler = createMcpHandler(() => {
			const server = new McpServer({ name: "test", version: "1" });
			registerTools(server, env.NOTES, () => calls++);
			return server;
		});
		const call = async (name: string, args: Record<string, unknown>, id: number) => {
			const response = await handler.fetch(
				new Request("https://example.com/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "tools/call",
						"Mcp-Name": name,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: META, name, arguments: args } }),
				}),
				{ authInfo: authFor(TEST_CALLER) },
			);
			// A modern reply is plain JSON; an event-stream reply has a "data: " line.
			const text = await response.text();
			const data = text.split("\n").find((l) => l.startsWith("data: "));
			return JSON.parse(data ? data.slice(6) : text).result;
		};
		const created = await call("create_note", { title: "Notify me", body: "x", category: "general" }, 1);
		expect(calls).toBe(1);
		await call("delete_note", { id: created.structuredContent.id }, 2);
		expect(calls).toBe(2);
	});

	// The stream itself: a client opens subscriptions/listen and then hears the notification.
	// Uses the same createMcpHandler as the Worker, with its notify controls.
	it("reaches a client holding a subscriptions/listen stream", async () => {
		const handler = createMcpHandler(() => {
			const server = new McpServer({ name: "test", version: "1" });
			registerResources(server, env.NOTES);
			return server;
		});
		const controller = new AbortController();
		const listen = await handler.fetch(
			new Request("https://example.com/mcp", {
				method: "POST",
				signal: controller.signal,
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2026-07-28",
					"Mcp-Method": "subscriptions/listen",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "subscriptions/listen",
					params: { _meta: META, notifications: { resourcesListChanged: true } },
				}),
			}),
		);
		expect(listen.status).toBe(200);
		const reader = listen.body!.getReader();
		const decoder = new TextDecoder();
		let received = "";
		const readUntil = async (text: string) => {
			while (!received.includes(text)) {
				const { done, value } = await reader.read();
				if (done) break;
				received += decoder.decode(value, { stream: true });
			}
			return received.includes(text);
		};

		expect(await readUntil("notifications/subscriptions/acknowledged")).toBe(true);
		expect(received).not.toContain("list_changed");

		handler.notify.resourcesChanged();
		expect(await readUntil("notifications/resources/list_changed")).toBe(true);

		controller.abort();
	});
});
