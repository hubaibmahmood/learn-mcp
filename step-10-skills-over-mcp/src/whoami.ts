import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "./tenant";

// A small tool that shows what the server knows about the person calling. It is how you
// check, in Claude or ChatGPT, that sign-in, the chosen company and the role really arrive.
export function registerWhoami(server: McpServer): void {
	server.registerTool(
		"whoami",
		{
			title: "Who am I",
			description:
				"Shows which signed-in user is calling, which company they connected as, and their current role (admin or member) in it. Use it when the user asks who they are signed in as or what they are allowed to do. Takes no input.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				userId: z.string(),
				orgId: z.string().describe("The company chosen when this app connected."),
				role: z.enum(["admin", "member"]).describe("The role in that company right now."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const tenant = getTenant(ctx);
			return {
				content: [{ type: "text", text: `Signed in as user ${tenant.userId}, company ${tenant.orgId}, role ${tenant.role}.` }],
				structuredContent: { userId: tenant.userId, orgId: tenant.orgId, role: tenant.role },
			};
		},
	);
}
