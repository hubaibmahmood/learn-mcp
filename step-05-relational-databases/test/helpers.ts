/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Caller } from "../src/caller";
import { mcpHandler } from "../src/mcp";

// What index.ts hands to the MCP handler after the sign-in check, for a made-up caller.
export const authFor = (caller: Caller): AuthInfo => ({ token: "", clientId: "test-app", scopes: [], extra: { caller } });

export const TEST_CALLER: Caller = { userId: "user_test", orgId: "org_test", role: "admin" };

// Sends one JSON-RPC request to the MCP handler as `caller` and returns the whole message.
export async function rpcAs(caller: Caller, method: string, params: Record<string, unknown>, id = 1) {
	const response = await mcpHandler.fetch(
		new Request("https://example.com/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
		}),
		{ authInfo: authFor(caller) },
	);
	const text = await response.text();
	const data = text.split("\n").find((l) => l.startsWith("data: "));
	return JSON.parse(data ? data.slice(6) : text) as { result?: any; error?: any };
}

export async function callToolAs(caller: Caller, name: string, args: Record<string, unknown> = {}) {
	const message = await rpcAs(caller, "tools/call", { name, arguments: args });
	return message.result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
}

export { env };

// Every statement of every migration in migrations/, in order, so each test database gets the
// same tables `cf d1 migrations apply` creates.
const files = import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
export const migrationStatements = Object.keys(files)
	.sort()
	.flatMap((name) => files[name]!.split(";").map((s) => s.trim()).filter(Boolean));

// Better Auth rate-limits sign-ups per address, and every test comes from the same one: clear the
// counters before a test that signs someone up.
export const resetRateLimits = () => env.DB.prepare("DELETE FROM rateLimit").run();
