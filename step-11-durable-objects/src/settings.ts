import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./for-tenant";
import { getTenant, tenantKey } from "./tenant";

// A company's settings: currency, the month its fiscal year starts, and the sales threshold. They live in Neon (control.company_settings,
// row-level security forced, see migration 0010), and are cached in Workers KV under tenantKey(tenant, "settings") for a few
// minutes, because every report reads them. An update clears the cached copy as soon as the database has committed.

export const DEFAULT_SETTINGS = { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 0 } as const;
const CACHE_SECONDS = 300;

export const settingsSchema = z.object({
	currency: z.string().regex(/^[A-Z]{3}$/, "a three-letter currency code in capitals, such as USD"),
	fiscalYearStartMonth: z.number().int().min(1).max(12),
	salesThreshold: z.number().min(0).max(1_000_000_000_000),
});
export type Settings = z.infer<typeof settingsSchema>;

const forbidden = (what: string) => ({
	isError: true as const,
	content: [{ type: "text" as const, text: `403 Forbidden: only a company admin can ${what}. Ask an admin of your company to do it. Retrying will not help.` }],
});

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: string };
const fromRow = (row: Row): Settings => ({ currency: row.currency, fiscalYearStartMonth: Number(row.fiscal_year_start_month), salesThreshold: Number(row.sales_threshold) });

/** Reads the company's settings: the KV copy if there is a good one, otherwise the database (and then the cache is filled). */
export async function readSettings(ctx: Parameters<typeof getTenant>[0]): Promise<{ settings: Settings; cached: boolean }> {
	const tenant = getTenant(ctx);
	const key = tenantKey(tenant, "settings");
	const hit = settingsSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json"));
	if (hit.success) return { settings: hit.data, cached: true };
	const settings = await forTenant(ctx, async (client) => {
		const { rows } = await client.query<Row>("SELECT currency, fiscal_year_start_month, sales_threshold FROM control.company_settings");
		return rows[0] ? fromRow(rows[0]) : { ...DEFAULT_SETTINGS };
	});
	await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
	return { settings, cached: false };
}

const outputSchema = z.object({
	currency: z.string(),
	fiscalYearStartMonth: z.number(),
	salesThreshold: z.number(),
});

export function registerSettingsTools(server: McpServer): void {
	server.registerTool(
		"get_company_settings",
		{
			title: "Get company settings",
			description:
				"Shows the user's company settings: the currency, the month its fiscal year starts (1 to 12), and the sales threshold. Any member of the company may read them. Takes no input.",
			inputSchema: z.object({}),
			outputSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const { settings } = await readSettings(ctx);
			return {
				content: [{ type: "text" as const, text: `Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; sales threshold ${settings.salesThreshold}.` }],
				structuredContent: settings,
			};
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Update company settings",
			description:
				"Changes the user's company settings. Give only the ones to change: currency (a three-letter code such as EUR), fiscalYearStartMonth (1 to 12) and salesThreshold (zero or more). Only company admins may use it: a member gets a 403 Forbidden error, so don't retry it for them, just tell them an admin is needed.",
			inputSchema: z.object({
				currency: z.string().regex(/^[A-Z]{3}$/, "a three-letter currency code in capitals, such as USD").optional(),
				fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
				salesThreshold: z.number().min(0).max(1_000_000_000_000).optional(),
			}),
			outputSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (args, ctx) => {
			const tenant = getTenant(ctx);
			if (tenant.role !== "admin") return forbidden("change the company settings");
			if (args.currency === undefined && args.fiscalYearStartMonth === undefined && args.salesThreshold === undefined) {
				return { isError: true as const, content: [{ type: "text" as const, text: "Nothing to change: give at least one of currency, fiscalYearStartMonth or salesThreshold." }] };
			}
			// One statement: insert the company's row if it has none, otherwise change only the fields that were given.
			const settings = await forTenant(
				ctx,
				async (client, t) => {
					const { rows } = await client.query<Row>(
						`INSERT INTO control.company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
						 VALUES ($1, COALESCE($2::text, 'USD'), COALESCE($3::smallint, 1), COALESCE($4::numeric, 0), $5)
						 ON CONFLICT (org_id) DO UPDATE SET
						   currency = COALESCE($2::text, s.currency),
						   fiscal_year_start_month = COALESCE($3::smallint, s.fiscal_year_start_month),
						   sales_threshold = COALESCE($4::numeric, s.sales_threshold),
						   updated_by = $5, updated_at = now()
						 RETURNING currency, fiscal_year_start_month, sales_threshold`,
						[t.orgId, args.currency ?? null, args.fiscalYearStartMonth ?? null, args.salesThreshold ?? null, t.userId],
					);
					return fromRow(rows[0]!);
				},
				{ write: true },
			);
			// The database has committed, so clear the cached copy: the next read fills it again with the new values.
			await env.SETTINGS_CACHE.delete(tenantKey(tenant, "settings"));
			return {
				content: [{ type: "text" as const, text: `Updated. Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; sales threshold ${settings.salesThreshold}.` }],
				structuredContent: settings,
			};
		},
	);
}
