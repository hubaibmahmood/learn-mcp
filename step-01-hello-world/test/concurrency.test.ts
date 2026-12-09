import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Sends one tools/call request for `greet` and returns the structured greeting.
async function callGreet(name: string, id: number): Promise<string> {
	const response = await SELF.fetch("https://example.com/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name: "greet", arguments: { name } },
		}),
	});
	expect(response.status).toBe(200);
	// The reply is a server-sent event: "event: message" then "data: {json-rpc}".
	const text = await response.text();
	const data = text.split("\n").find((line) => line.startsWith("data: "));
	const message = JSON.parse(data!.slice("data: ".length));
	expect(message.id).toBe(id);
	return message.result.structuredContent.greeting as string;
}

describe("stateless /mcp", () => {
	it("answers 20 concurrent greet calls, each with its own name", async () => {
		const names = Array.from({ length: 20 }, (_, i) => `Person${i + 1}`);
		const greetings = await Promise.all(names.map((name, i) => callGreet(name, i + 1)));

		greetings.forEach((greeting, i) => {
			expect(greeting).toContain(names[i]);
			// No other caller's name may leak in. "Person1" is a prefix of "Person10", so match whole words.
			for (const other of names.filter((n) => n !== names[i])) {
				expect(greeting).not.toMatch(new RegExp(`\\b${other}\\b`));
			}
		});
	});
});
