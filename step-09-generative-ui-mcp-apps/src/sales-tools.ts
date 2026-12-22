import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { getTenant } from "./tenant";
import { forTenant } from "./for-tenant";
import { ANOMALY_SQL, FLAT_QUESTION_NAMES, FLAT_QUESTIONS, QUESTION_NAMES, QUESTIONS } from "./queries";

// Three READ-ONLY tools over the sales database. None of them accepts SQL, a company or a user:
// the model chooses among fixed queries, and the company comes from the verified sign-in
// (getTenant), so a model can only ever see its own company's rows. Tools are written for the
// model, so each description says what the tool is for and when NOT to use it.

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const rowLimit = z.number().int().min(1, "limit must be at least 1").max(50, "limit is at most 50").default(10).describe("Maximum number of rows to return (1 to 50). Defaults to 10.");
const rows = z.array(z.record(z.string(), z.unknown()));

// Turns a database failure into an error the model can explain to the person, without leaking
// connection details.
function databaseError(error: unknown) {
	// Log WHAT failed, never its message: a database message can quote a value from a row ("invalid input syntax for ...: 'Ayesha'").
	console.error("sales tool failed:", describeFailure(error));
	return {
		isError: true as const,
		content: [{ type: "text" as const, text: "The sales database could not answer right now. This is usually temporary: tell the user and try again in a moment." }],
	};
}

export function describeFailure(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return `${error instanceof Error ? error.name : typeof error}${typeof code === "string" ? ` (${code})` : ""}`;
}

const asText = (value: unknown) => JSON.stringify(value, null, 1);

export function registerSalesTools(server: McpServer): void {
	server.registerTool(
		"describe_schema",
		{
			title: "Describe the sales database",
			description:
				"Show how the sales database is organized: each table, its columns and types, its primary key and its foreign keys. Use it first when the user asks what data exists, how it is organized or why it is designed this way, or before you choose a question for answer_business_question. 'sales' is the clean normalized design (customers, categories, products, orders, order_items, policy_documents, policy_passages); 'staging' holds the old flat spreadsheet and the steps between. It describes structure only, never rows, so it cannot answer questions about the business numbers.",
			inputSchema: z.object({
				schema: z.enum(["sales", "staging"]).default("sales").describe("'sales' for the normalized tables (default), 'staging' for the flat spreadsheet and the intermediate forms."),
			}),
			outputSchema: z.object({
				schema: z.string(),
				tables: z.array(
					z.object({
						name: z.string(),
						columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
						primaryKey: z.array(z.string()),
						foreignKeys: z.array(z.object({ columns: z.array(z.string()), references: z.string() })),
					}),
				),
			}),
			annotations,
		},
		async ({ schema }, ctx) => {
			getTenant(ctx); // structure is not company data, but only signed-in people get it
			try {
				const tables = await forTenant(ctx, (client) => readSchema(client, schema));
				const text = tables
					.map((t) => `${schema}.${t.name} (${t.columns.map((c) => `${c.name} ${c.type}`).join(", ")})\n  primary key: ${t.primaryKey.join(", ") || "none"}${t.foreignKeys.map((f) => `\n  foreign key (${f.columns.join(", ")}) -> ${f.references}`).join("")}`)
					.join("\n");
				return { content: [{ type: "text" as const, text }], structuredContent: { schema, tables } };
			} catch (error) {
				return databaseError(error);
			}
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a business question",
			description: `Answer one of ten fixed sales questions from the user's own company data, and return the rows. Use it for any question about revenue, products, customers or orders. Pick the closest question; if none fits, say so instead of guessing. Questions: ${QUESTION_NAMES.map((q) => `${q} (${QUESTIONS[q].description})`).join(" ")} Revenue is quantity times the price paid on each order. It cannot run other queries or change data. If the result has no rows, the company has no matching sales yet.`,
			inputSchema: z.object({
				question: z.enum(QUESTION_NAMES).describe("Which named question to answer."),
				limit: rowLimit,
			}),
			outputSchema: z.object({ question: z.string(), description: z.string(), rows }),
			annotations,
		},
		async ({ question, limit }, ctx) => {
			const tenant = getTenant(ctx);
			try {
				const result = await forTenant(ctx, (client) => client.query(QUESTIONS[question].sql, [tenant.orgId, limit]));
				const structured = { question, description: QUESTIONS[question].description, rows: result.rows };
				const text = result.rows.length ? `${question}: ${result.rows.length} row(s)\n${asText(result.rows)}` : `${question}: no rows. This company has no matching sales yet.`;
				return { content: [{ type: "text" as const, text }], structuredContent: structured };
			} catch (error) {
				return databaseError(error);
			}
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare the flat spreadsheet with the normalized design",
			description:
				"Ask the same question of the old flat spreadsheet and of the normalized tables, and show where the flat design goes wrong: a customer with two cities, products crammed into one cell, facts repeated on every row. Use it when the user asks why the data was redesigned, what normalization fixed, or why numbers from the spreadsheet disagreed. It is a teaching comparison, not the place for normal business questions: use answer_business_question for those.",
			inputSchema: z.object({
				question: z.enum(FLAT_QUESTION_NAMES).describe("Which question to run against both designs."),
				limit: rowLimit,
			}),
			outputSchema: z.object({
				question: z.string(),
				flat: rows,
				normalized: rows,
				anomalies: z.object({
					customersWithSeveralCities: z.array(z.object({ email: z.string(), cities: z.array(z.string()) })),
					spreadsheetRowsWithSeveralProductsInOneCell: z.number(),
					averageRowsRepeatingEachCustomer: z.number().nullable(),
				}),
			}),
			annotations,
		},
		async ({ question, limit }, ctx) => {
			const tenant = getTenant(ctx);
			try {
				const out = await forTenant(ctx, async (client) => {
					const flat = await client.query(FLAT_QUESTIONS[question], [tenant.orgId, limit]);
					const normalized = await client.query(QUESTIONS[question].sql, [tenant.orgId, limit]);
					const cities = await client.query<{ email: string; cities: string[] }>(ANOMALY_SQL.customersWithSeveralCities, [tenant.orgId]);
					const multi = await client.query<{ rows: number }>(ANOMALY_SQL.multiProductRows, [tenant.orgId]);
					const repeat = await client.query<{ rows_per_customer: number | null }>(ANOMALY_SQL.rowsPerCustomer, [tenant.orgId]);
					return {
						question,
						flat: flat.rows,
						normalized: normalized.rows,
						anomalies: {
							customersWithSeveralCities: cities.rows,
							spreadsheetRowsWithSeveralProductsInOneCell: multi.rows[0]?.rows ?? 0,
							averageRowsRepeatingEachCustomer: repeat.rows[0]?.rows_per_customer ?? null,
						},
					};
				});
				const text =
					`${question}, flat spreadsheet:\n${asText(out.flat)}\n\n${question}, normalized tables:\n${asText(out.normalized)}\n\n` +
					`Problems in the flat design: ${out.anomalies.customersWithSeveralCities.length} customer(s) appear with more than one city ` +
					`(${out.anomalies.customersWithSeveralCities.map((c) => `${c.email}: ${c.cities.join(" and ")}`).join("; ") || "none"}), ` +
					`${out.anomalies.spreadsheetRowsWithSeveralProductsInOneCell} spreadsheet row(s) put several products in one cell, ` +
					`and each customer's details repeat on about ${out.anomalies.averageRowsRepeatingEachCustomer ?? 0} rows.`;
				return { content: [{ type: "text" as const, text }], structuredContent: out };
			} catch (error) {
				return databaseError(error);
			}
		},
	);
}

type TableInfo = {
	name: string;
	columns: { name: string; type: string; nullable: boolean }[];
	primaryKey: string[];
	foreignKeys: { columns: string[]; references: string }[];
};

// Reads structure from Postgres's own catalog. The schema name is a bind parameter, never pasted into SQL.
async function readSchema(client: Client, schema: "sales" | "staging"): Promise<TableInfo[]> {
	const columns = await client.query<{ table_name: string; column_name: string; data_type: string; udt_name: string; is_nullable: string }>(
		`SELECT table_name, column_name, data_type, udt_name, is_nullable FROM information_schema.columns
		 WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
		[schema],
	);
	const constraints = await client.query<{ table_name: string; kind: string; columns: string[]; references: string | null }>(
		`SELECT c.relname AS table_name, k.contype AS kind,
			(SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(k.conkey) WITH ORDINALITY AS u(attnum, ord)
				JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum) AS columns,
			CASE WHEN k.contype = 'f' THEN (SELECT n2.nspname || '.' || c2.relname FROM pg_class c2 JOIN pg_namespace n2 ON n2.oid = c2.relnamespace WHERE c2.oid = k.confrelid) END AS references
		 FROM pg_constraint k
		 JOIN pg_class c ON c.oid = k.conrelid
		 JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = $1 AND k.contype IN ('p', 'f')
		 ORDER BY c.relname, k.conname`,
		[schema],
	);
	const tables = new Map<string, TableInfo>();
	for (const c of columns.rows) {
		const table = tables.get(c.table_name) ?? { name: c.table_name, columns: [], primaryKey: [], foreignKeys: [] };
		table.columns.push({ name: c.column_name, // pgvector's column type is reported as "USER-DEFINED": name it.
			type: c.data_type === "USER-DEFINED" ? c.udt_name : c.data_type, nullable: c.is_nullable === "YES" });
		tables.set(c.table_name, table);
	}
	for (const k of constraints.rows) {
		const table = tables.get(k.table_name);
		if (!table) continue;
		if (k.kind === "p") table.primaryKey = k.columns;
		else if (k.references) table.foreignKeys.push({ columns: k.columns, references: k.references });
	}
	return [...tables.values()];
}
