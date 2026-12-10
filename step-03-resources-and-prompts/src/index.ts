import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

// Builds a brand-new McpServer. The handler calls this for EVERY request, so no
// server object (and nothing about a request) is ever shared between callers.
// The notes live in the NOTES KV namespace, never in this Worker's memory.
function createServer(): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });
	// Tools change notes; after a change, tell clients listening on this handler that the
	// list of note resources changed.
	registerTools(server, env.NOTES, () => handler.notify.resourcesChanged());
	registerResources(server, env.NOTES);
	registerPrompts(server);
	return server;
}

// Created once, when the Worker starts. It holds no request data, only the factory.
const handler = createMcpHandler(createServer);

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		// createMcpHandler serves /mcp itself and answers other paths with 404.
		// Don't export the handler directly: Wrangler would treat it as a class.
		return handler(request, env, ctx);
	},
};
