import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "./tenant";

const MAX_MEMBERS = 100;

// Admin-only: who is in the caller's company. It shows the role check at work. The company
// comes from the verified token, never from an argument, so an admin can only ever list
// their own company, and the role is the one looked up on this request.
export function registerMembersTool(server: McpServer, db: D1Database): void {
	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List the people in the user's company with their name, email and role (admin or member). Only company admins may use it: a member gets a 403 Forbidden error, so don't retry it for them, just tell them an admin is needed. Takes no input.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const tenant = getTenant(ctx);
			if (tenant.role !== "admin") {
				return {
					isError: true as const,
					content: [{ type: "text" as const, text: "403 Forbidden: only a company admin can list the members. Ask an admin of your company to do it. Retrying will not help." }],
				};
			}
			const { results } = await db
				.prepare(
					`SELECT m.userId AS userId, u.name AS name, u.email AS email, m.role AS role
					 FROM member m JOIN user u ON u.id = m.userId
					 WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT ?`,
				)
				.bind(tenant.orgId, MAX_MEMBERS)
				.all<{ userId: string; name: string; email: string; role: string }>();
			return {
				content: [{ type: "text" as const, text: `${results.length} member(s):\n${results.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n")}` }],
				structuredContent: { members: results },
			};
		},
	);
}
