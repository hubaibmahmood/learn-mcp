import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { CompanyAdapter } from "./auth-instance";
import { INVITE_DAYS, MAX_PENDING } from "./invitations";
import { getTenant } from "./tenant";

// The company's own life: which companies am I in, invite someone, remove someone. None of these tools takes a company or a
// user id: the company comes from the verified token, the person to invite or remove is named by email, and the caller's role is
// the one looked up on this request. Invitations and members are written through Better Auth's own database adapter, because
// the plugin's endpoints expect a signed-in browser session, not the connector's OAuth token. So every tool checks the admin role itself.

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const refuse = (value: string) => ({ isError: true as const, content: [{ type: "text" as const, text: value }] });
const forbidden = (what: string) => refuse(`403 Forbidden: only a company admin can ${what}. Ask an admin of your company to do it. Retrying will not help.`);

const email = z.string().trim().toLowerCase().email().max(254).describe("The person's email address.");

export function registerCompanyTools(server: McpServer, db: D1Database, getAdapter: () => Promise<CompanyAdapter>): void {
	server.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"Lists every company the user belongs to, with their role in each, and says which one this connection works in. No tool can switch the company: to work in another one, the user disconnects and reconnects the app and chooses that company. Takes no input.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				companies: z.array(z.object({ orgId: z.string(), name: z.string(), role: z.string(), current: z.boolean() })),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const tenant = getTenant(ctx);
			const { results } = await db
				.prepare(
					`SELECT o.id AS orgId, o.name AS name, m.role AS role
					 FROM member m JOIN organization o ON o.id = m.organizationId
					 WHERE m.userId = ? ORDER BY m.createdAt LIMIT 50`,
				)
				.bind(tenant.userId)
				.all<{ orgId: string; name: string; role: string }>();
			const companies = results.map((c) => ({ ...c, current: c.orgId === tenant.orgId }));
			const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`);
			return {
				content: [{ type: "text" as const, text: `${companies.length} company(ies):\n${lines.join("\n")}\nThis connection works in one company only. To work in another, disconnect and reconnect the app and choose that company.` }],
				structuredContent: { companies },
			};
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite a member",
			description:
				`Invites a person to the user's company by email and returns a link to give them (the server sends no email). The person opens the link, signs in with that same email address and joins with the role given (member unless you say admin). The link works once and for ${INVITE_DAYS} days. Only company admins may use it: a member gets a 403 Forbidden error, so don't retry it for them, just tell them an admin is needed.`,
			inputSchema: z.object({ email, role: z.enum(["member", "admin"]).default("member") }),
			outputSchema: z.object({ link: z.string(), email: z.string(), role: z.string(), expiresAt: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async (args, ctx) => {
			const tenant = getTenant(ctx);
			if (tenant.role !== "admin") return forbidden("invite people");
			const adapter = await getAdapter();
			const already = await db
				.prepare("SELECT 1 AS found FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?")
				.bind(tenant.orgId, args.email)
				.first();
			if (already) return refuse(`${args.email} is already a member of your company.`);
			const pending = await adapter.findMany({ model: "invitation", where: [{ field: "organizationId", value: tenant.orgId }, { field: "status", value: "pending" }], limit: MAX_PENDING + 1 });
			if (pending.length > MAX_PENDING) return refuse(`Your company has ${MAX_PENDING} invitations waiting. Wait for some to be used or expire.`);
			// One open invitation per address: a new one replaces the old link.
			for (const old of pending.filter((p) => String(p.email).toLowerCase() === args.email)) {
				await adapter.update({ model: "invitation", where: [{ field: "id", value: old.id }], update: { status: "canceled" } });
			}
			const now = new Date();
			const expiresAt = new Date(now.getTime() + INVITE_DAYS * 24 * 60 * 60 * 1000);
			const invitation = await adapter.create({
				model: "invitation",
				data: { organizationId: tenant.orgId, email: args.email, role: args.role, status: "pending", expiresAt, createdAt: now, inviterId: tenant.userId },
			});
			const link = `${env.BETTER_AUTH_URL}/accept-invitation?id=${invitation.id}`;
			return {
				content: [{ type: "text" as const, text: `Invitation created for ${args.email} as ${args.role}. The server sends no email, so give them this link: ${link}\nIt works once, until ${expiresAt.toISOString()}, and only for someone signed in with ${args.email}.` }],
				structuredContent: { link, email: args.email, role: args.role, expiresAt: expiresAt.toISOString() },
			};
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove a member",
			description:
				"Removes a person from the user's company, named by email. They lose access on their very next call, even if their connection is still open. The user cannot remove themselves. Only company admins may use it: a member gets a 403 Forbidden error, so don't retry it for them, just tell them an admin is needed.",
			inputSchema: z.object({ email }),
			outputSchema: z.object({ removed: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		},
		async (args, ctx) => {
			const tenant = getTenant(ctx);
			if (tenant.role !== "admin") return forbidden("remove people");
			const target = await db
				.prepare("SELECT m.userId AS userId FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?")
				.bind(tenant.orgId, args.email)
				.first<{ userId: string }>();
			if (!target) return refuse(`${args.email} is not a member of your company.`);
			if (target.userId === tenant.userId) return refuse("You cannot remove yourself. Ask another admin to do it.");
			const adapter = await getAdapter();
			await adapter.delete({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }, { field: "userId", value: target.userId }] });
			return { content: [{ type: "text" as const, text: `Removed ${args.email}. They lose access on their next call.` }], structuredContent: { removed: args.email } };
		},
	);
}
