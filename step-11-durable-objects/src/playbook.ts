import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./for-tenant";
import { getTenant, type ToolContext } from "./tenant";

// A company's playbook: its sales targets, product terms and sign-off steps. They live in Neon (control.company_playbook,
// row-level security forced, migration 0016) and src/skills.ts turns them into the company-playbook skill. They are DATA
// an admin typed: the skill quotes them under a fixed heading and never lets them act as instructions.

export const PLAYBOOK_LIMITS = { salesTargets: 600, productTerms: 1500, signOffSteps: 1500 } as const;

// Plain text only: letters, punctuation, new lines and tabs. Control characters (and the invisible ones that hide text) are refused.
const FORBIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/;
const field = (max: number, what: string) =>
	z
		.string()
		.max(max, `${what} is at most ${max} characters`)
		.refine((value) => !FORBIDDEN.test(value), `${what} must be plain text: no control or invisible characters`);

export const playbookSchema = z.object({
	salesTargets: z.string(),
	productTerms: z.string(),
	signOffSteps: z.string(),
});
export type Playbook = z.infer<typeof playbookSchema>;

export const EMPTY_PLAYBOOK: Playbook = { salesTargets: "", productTerms: "", signOffSteps: "" };

type Row = { sales_targets: string; product_terms: string; sign_off_steps: string };
const fromRow = (row: Row): Playbook => ({ salesTargets: row.sales_targets, productTerms: row.product_terms, signOffSteps: row.sign_off_steps });

/** The caller's own company playbook (an empty one when the company has not written any). The company comes from the tenant context only. */
export function readPlaybook(ctx: ToolContext): Promise<Playbook> {
	return forTenant(ctx, async (client) => {
		const { rows } = await client.query<Row>("SELECT sales_targets, product_terms, sign_off_steps FROM control.company_playbook");
		return rows[0] ? fromRow(rows[0]) : { ...EMPTY_PLAYBOOK };
	});
}

const forbidden = {
	isError: true as const,
	content: [{ type: "text" as const, text: "403 Forbidden: only a company admin can change the company playbook. Ask an admin of your company to do it. Retrying will not help." }],
};

export function registerPlaybookTool(server: McpServer): void {
	server.registerTool(
		"update_company_playbook",
		{
			title: "Update the company playbook",
			description:
				"Changes the user's company playbook, which the server shows to the model as the company-playbook skill: sales targets (up to 600 characters), product terms (up to 1500) and sign-off steps (up to 1500). " +
				"Give only the fields to change; an empty string clears a field. Write plain text, one point per line: it is stored and shown as quoted data, never run as instructions. " +
				"Only company admins may use it: a member gets a 403 Forbidden error, so don't retry it for them, just tell them an admin is needed. The new text reaches the model the next time it loads the skill, and the user is asked to approve the changed skill again.",
			inputSchema: z.object({
				salesTargets: field(PLAYBOOK_LIMITS.salesTargets, "salesTargets").optional(),
				productTerms: field(PLAYBOOK_LIMITS.productTerms, "productTerms").optional(),
				signOffSteps: field(PLAYBOOK_LIMITS.signOffSteps, "signOffSteps").optional(),
			}),
			outputSchema: playbookSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (args, ctx) => {
			const tenant = getTenant(ctx);
			if (tenant.role !== "admin") return forbidden;
			if (args.salesTargets === undefined && args.productTerms === undefined && args.signOffSteps === undefined) {
				return { isError: true as const, content: [{ type: "text" as const, text: "Nothing to change: give at least one of salesTargets, productTerms or signOffSteps." }] };
			}
			const playbook = await forTenant(
				ctx,
				async (client, t) => {
					const { rows } = await client.query<Row>(
						`INSERT INTO control.company_playbook AS p (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
						 VALUES ($1, COALESCE($2::text, ''), COALESCE($3::text, ''), COALESCE($4::text, ''), $5)
						 ON CONFLICT (org_id) DO UPDATE SET
						   sales_targets = COALESCE($2::text, p.sales_targets),
						   product_terms = COALESCE($3::text, p.product_terms),
						   sign_off_steps = COALESCE($4::text, p.sign_off_steps),
						   updated_by = $5, updated_at = now()
						 RETURNING sales_targets, product_terms, sign_off_steps`,
						[t.orgId, args.salesTargets ?? null, args.productTerms ?? null, args.signOffSteps ?? null, t.userId],
					);
					return fromRow(rows[0]!);
				},
				{ write: true },
			);
			return {
				content: [{ type: "text" as const, text: "Updated the company playbook. The company-playbook skill now carries the new text." }],
				structuredContent: playbook,
			};
		},
	);
}
