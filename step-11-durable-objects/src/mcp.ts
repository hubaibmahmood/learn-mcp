import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { getAdapter } from "./auth-instance";
import { registerCompanyTools } from "./company";
import { registerDraftTools } from "./draft-tools";
import { registerMembersTool } from "./members";
import { registerOrderFormTool } from "./order-form";
import { registerOrderTools } from "./order-tools";
import { registerPlaybookTool } from "./playbook";
import { limitWriteTools } from "./rate-limit";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { registerSettingsTools } from "./settings";
import { skillsExtension } from "./skills";
import { registerWhoami } from "./whoami";
import { registerWidgets } from "./widgets";

// Builds a brand-new McpServer. The handler calls this for EVERY request, so no
// server object (and nothing about a request) is ever shared between callers.
// The sales data lives in Neon Postgres and the sign-in data in D1, never in this Worker's memory.
function createServer(): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-11", version: "1.0.0" });
	// First, before any tool is registered: every write tool checks the user's rate limit before it runs.
	limitWriteTools(server);
	// Tools reach the database only through forTenant (src/for-tenant.ts), which reads the Hyperdrive connection string
	// when a tool runs, not when the server is built, so a request that never touches the database never needs it.
	registerSalesTools(server);
	registerOrderTools(server);
	// The draft order a user builds over several calls, kept in their own Durable Object.
	registerDraftTools(server);
	// The order form and the three widgets (the screens that show the orders, the sales chart and the form).
	registerOrderFormTool(server);
	registerWidgets(server);
	registerSearchTools(server);
	registerWhoami(server);
	registerMembersTool(server, env.DB);
	registerCompanyTools(server, env.DB, getAdapter);
	registerSettingsTools(server);
	registerPlaybookTool(server);
	// Skills over MCP: skills/list, skills/get and the skill:// files. The skills are built per caller (src/skills.ts).
	skillsExtension.attach(server);
	return server;
}

// Created once, when the Worker starts. It holds no request data, only the factory.
// It does NOT check who is calling: index.ts only reaches it after the sign-in check.
export const mcpHandler = createMcpHandler(createServer);
