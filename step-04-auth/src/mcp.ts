import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { registerMembersTool } from "./members";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";
import { registerWhoami } from "./whoami";

// Builds a brand-new McpServer. The handler calls this for EVERY request, so no
// server object (and nothing about a request) is ever shared between callers.
// The notes live in the NOTES KV namespace, never in this Worker's memory.
function createServer(): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
	// Tools change notes; after a change, tell clients listening on this handler that the
	// list of note resources changed.
	registerTools(server, env.NOTES, () => mcpHandler.notify.resourcesChanged());
	registerResources(server, env.NOTES);
	registerPrompts(server);
	registerWhoami(server);
	registerMembersTool(server, env.DB);
	return server;
}

// Created once, when the Worker starts. It holds no request data, only the factory.
// It does NOT check who is calling: index.ts only reaches it after the sign-in check.
export const mcpHandler = createMcpHandler(createServer);
