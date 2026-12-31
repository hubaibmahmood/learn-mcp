import pg from "pg";
import { inject } from "vitest";
import type { Caller } from "./helpers";
import { ANOMALY_SQL, FLAT_QUESTION_NAMES, FLAT_QUESTIONS, LIST_ORDERS_SQL, QUESTION_NAMES, QUESTIONS, SUMMARY_BY, SUMMARY_SQL, SUMMARY_TOTAL_SQL } from "../src/queries";
import { query, seedCompany, withDb, withRole } from "./db-helpers";
import { callToolAs } from "./helpers";

// THE DATA MATRIX (book lesson 19.12). It acts as one company against EVERY table and EVERY tool and looks for anything
// that belongs to the other company. It returns a list of violations: an empty list means the data stayed apart, and the
// test files also PLANT bugs to prove the list is not empty when it should not be.

export const CONNECTOR_ROLE = "stockroom_step11_app";

export type Companies = { x: string; y: string };
export const caller = (orgId: string): Caller => ({ userId: `user_${orgId}`, orgId, role: "member" });

// Two companies with the same demo sales, made easy to tell apart: every name carries the company's marker ("[X]" or "[Y]"),
// the second company sold twice as many units, and each has one customer and one product the other doesn't.
export async function arrangeCompanies(c: Companies): Promise<void> {
	await seedCompany(c.x);
	await seedCompany(c.y);
	await withDb(async (client) => {
		for (const [org, mark] of [[c.x, "[X]"], [c.y, "[Y]"]] as const) {
			await client.query(`UPDATE sales.customers SET name = name || ' ${mark}' WHERE org_id = $1`, [org]);
			await client.query(`UPDATE sales.products SET name = name || ' ${mark}' WHERE org_id = $1`, [org]);
			await client.query(`UPDATE sales.categories SET name = name || ' ${mark}' WHERE org_id = $1`, [org]);
			await client.query(`UPDATE staging.flat_sales_1nf SET customer_name = customer_name || ' ${mark}', product_name = product_name || ' ${mark}', category = category || ' ${mark}' WHERE org_id = $1`, [org]);
			await client.query(`UPDATE staging.flat_sales SET customer_name = customer_name || ' ${mark}', product_name = product_name || ' ${mark}' WHERE org_id = $1`, [org]);
			await client.query("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ($1, 9001, $2, $3, 'Lahore')", [org, `Only ${mark} Trading`, `only-${mark[1]!.toLowerCase()}@example.com`]);
			await client.query("INSERT INTO sales.products (org_id, product_id, category_id, name, list_price) SELECT $1, 9001, min(category_id), $2, 10 FROM sales.categories WHERE org_id = $1", [org, `Only ${mark} Gadget`]);
		}
		await client.query("UPDATE sales.order_items SET quantity = quantity * 2 WHERE org_id = $1", [c.y]);
	});
}

type Probe = { name: string; ok: boolean; detail?: string };

// ---------- 1. every table ----------

/**
 * Checks every table in sales and staging, as the connector role AND as the table owner (row-level security is forced on it):
 * RLS on and forced, a policy whose USING and WITH CHECK both name the company, no company set means no rows, company X sees
 * exactly its own rows and none of Y's, and a row can't be moved to the other company. `plant` runs first, inside the same
 * transaction, to plant a bug; the whole thing is rolled back at the end, so nothing planted stays.
 */
export async function tableViolations(c: Companies, plant?: (client: pg.Client) => Promise<void>): Promise<string[]> {
	const violations: string[] = [];
	await withDb(async (client) => {
		await client.query("BEGIN");
		try {
			await client.query("SET LOCAL lock_timeout = '5s'");
			if (plant) await plant(client);
			const ownerRole = (await client.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()")).rows[0]!.owner;
			const tables = (
				await client.query<{ schema: string; name: string; rls: boolean; forced: boolean }>(
					`SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
					 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
					 WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p') ORDER BY 1, 2`,
				)
			).rows;
			if (tables.length < 10) violations.push(`only ${tables.length} business tables found: the matrix would be checking too little`);

			const tryStatement = async (sql: string, params: unknown[] = []): Promise<{ code?: string; rowCount?: number }> => {
				await client.query("SAVEPOINT attempt");
				try {
					const result = await client.query(sql, params);
					await client.query("RELEASE SAVEPOINT attempt");
					return { rowCount: result.rowCount ?? 0 };
				} catch (error) {
					await client.query("ROLLBACK TO SAVEPOINT attempt");
					return { code: (error as { code?: string }).code ?? "unknown" };
				}
			};
			const count = async (table: string, where = "true", params: unknown[] = []) => Number((await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)).rows[0]!.n);
			const setCompany = (org: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);

			for (const t of tables) {
				const table = `${t.schema}.${t.name}`;
				if (!t.rls) violations.push(`${table}: row-level security is not enabled`);
				if (!t.forced) violations.push(`${table}: row-level security is not FORCED (the owner would skip it)`);
				const policies = (await client.query<{ qual: string | null; with_check: string | null; roles: string[] }>("SELECT qual, with_check, roles::text[] AS roles FROM pg_policies WHERE schemaname = $1 AND tablename = $2", [t.schema, t.name])).rows;
				if (policies.length === 0) violations.push(`${table}: no policy at all`);
				for (const p of policies) {
					if (!p.qual || !/app\.tenant_id/.test(p.qual) || !/org_id/.test(p.qual)) violations.push(`${table}: USING does not compare org_id with app.tenant_id`);
					if (!p.with_check) violations.push(`${table}: no WITH CHECK`);
					else if (!/app\.tenant_id/.test(p.with_check) || !/org_id/.test(p.with_check)) violations.push(`${table}: WITH CHECK does not compare org_id with app.tenant_id (it is ${p.with_check})`);
					if (!p.roles.includes("public")) violations.push(`${table}: the policy is only for ${p.roles.join(", ")}, so other roles are not covered`);
				}

				// Every column we may write (not generated ones), for the INSERT probe below.
				const columns = (await client.query<{ names: string }>("SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS names FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' AND attidentity = ''", [table])).rows[0]!.names;
				// What is really there (a superuser skips row-level security).
				const really = { x: await count(table, "org_id = $1", [c.x]), y: await count(table, "org_id = $1", [c.y]) };
				for (const role of [CONNECTOR_ROLE, ownerRole]) {
					await client.query(`SET LOCAL ROLE ${role}`);
					try {
						// No company set (never set, or set to nothing): nothing is visible.
						await client.query("RESET app.tenant_id");
						if ((await count(table)) !== 0) violations.push(`${table}: ${role} sees rows when no company is set`);
						await setCompany(c.x);
						const seen = await count(table);
						if (seen !== really.x) violations.push(`${table}: as company X, ${role} sees ${seen} rows but X has ${really.x}`);
						if ((await count(table, "org_id = $1", [c.y])) !== 0) violations.push(`${table}: as company X, ${role} can read Y's rows`);
						await setCompany(c.y);
						if ((await count(table)) !== really.y) violations.push(`${table}: as company Y, ${role} sees the wrong number of rows`);
						if ((await count(table, "org_id = $1", [c.x])) !== 0) violations.push(`${table}: as company Y, ${role} can read X's rows`);
						await setCompany(c.x);
						// DELETE or UPDATE aimed at Y's rows must touch nothing (or be refused for lack of privilege).
						const del = await tryStatement(`DELETE FROM ${table} WHERE org_id = $1`, [c.y]);
						if (del.rowCount) violations.push(`${table}: as company X, ${role} deleted ${del.rowCount} of Y's rows`);
						// A row can't be written for the other company (INSERT, or UPDATE moving a row): WITH CHECK refuses it with 42501.
						// (A policy with no WITH CHECK would also refuse it, by reusing USING. One with WITH CHECK (true) would not.)
						const insertForY = await tryStatement(
							`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},
								(SELECT jsonb_agg(to_jsonb(r) || jsonb_build_object('org_id', $1::text)) FROM (SELECT * FROM ${table} WHERE org_id = $2 LIMIT 1) r))`,
							[c.y, c.x],
						);
						if (insertForY.code !== "42501") violations.push(`${table}: as company X, ${role} could insert a row for company Y (${insertForY.code ?? `${insertForY.rowCount} row written`})`);
						const move = await tryStatement(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [c.y, c.x]);
						if (move.code !== "42501") violations.push(`${table}: as company X, ${role} could move a row to company Y (${move.code ?? `${move.rowCount} rows changed`})`);
					} finally {
						await client.query("RESET ROLE");
					}
				}
			}
		} finally {
			await client.query("ROLLBACK");
		}
	});
	return violations;
}

// ---------- 2. every tool ----------

export type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
export type CallTool = (who: Caller, name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
export const realTools: CallTool = (who, name, args) => callToolAs(who, name, args ?? {});

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const orderRows = (rows: Record<string, unknown>[]) => rows.map((r) => ({ orderId: r.order_id, orderNo: r.order_no, orderedOn: r.ordered_on, customer: r.customer, city: r.city, items: r.items, lines: r.lines, total: r.total }));

/**
 * Calls every tool as company `me` (the other company is `other`) and compares what comes back with what the database really
 * holds for `me` (read as a superuser). Violations: a result that differs from the company's own data, or that mentions the
 * other company's marker. Positive controls matter as much as negative ones: a tool that returns NOTHING for the caller's own
 * company is also a failure, because that is what a query run without a company set looks like.
 */
export async function toolViolations(call: CallTool, me: { org: string; mark: string }, other: { org: string; mark: string }): Promise<string[]> {
	const violations: string[] = [];
	const who = caller(me.org);
	const check = (label: string, result: ToolResult, expected: unknown, got: unknown) => {
		if (result.isError) return violations.push(`${label}: returned an error: ${result.content[0]?.text}`);
		if (JSON.stringify(result).includes(other.mark)) violations.push(`${label}: the answer mentions the other company (${other.mark})`);
		if (JSON.stringify(plain(got)) !== JSON.stringify(plain(expected))) violations.push(`${label}: the answer differs from the company's own data`);
	};
	const admin = async (sql: string, params: unknown[]) => (await query(sql, params)) as Record<string, unknown>[];

	for (const question of QUESTION_NAMES) {
		const result = await call(who, "answer_business_question", { question, limit: 10 });
		check(`answer_business_question ${question}`, result, await admin(QUESTIONS[question].sql, [me.org, 10]), result.structuredContent?.rows);
	}
	for (const question of FLAT_QUESTION_NAMES) {
		const result = await call(who, "compare_designs", { question, limit: 10 });
		check(`compare_designs ${question} (flat)`, result, await admin(FLAT_QUESTIONS[question], [me.org, 10]), result.structuredContent?.flat);
		check(`compare_designs ${question} (normalized)`, result, await admin(QUESTIONS[question].sql, [me.org, 10]), result.structuredContent?.normalized);
		check(`compare_designs ${question} (cities)`, result, await admin(ANOMALY_SQL.customersWithSeveralCities, [me.org]), (result.structuredContent?.anomalies?.customersWithSeveralCities ?? []).map((r: { email: string; cities: string[] }) => r));
	}
	for (const schema of ["sales", "staging"]) {
		const result = await call(who, "describe_schema", { schema });
		if (result.isError) violations.push(`describe_schema ${schema}: returned an error`);
	}

	// list_orders: every page, newest first, must be exactly this company's orders.
	const expectedOrders = orderRows(await admin(`SELECT o.order_id, o.order_no, to_char(o.ordered_on, 'YYYY-MM-DD') AS ordered_on, cu.name AS customer, cu.city, count(*)::int AS items, sum(i.quantity * i.unit_price)::float8 AS total,
		(SELECT json_agg(json_build_object('product', p.name, 'quantity', l.quantity) ORDER BY p.name) FROM sales.order_items l JOIN sales.products p ON p.org_id = l.org_id AND p.product_id = l.product_id WHERE l.org_id = $1 AND l.order_id = o.order_id) AS lines
		FROM sales.orders o JOIN sales.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
		WHERE o.org_id = $1 GROUP BY o.order_id, o.order_no, o.ordered_on, cu.customer_id, cu.name, cu.city ORDER BY o.ordered_on DESC, o.order_id DESC`, [me.org]));
	const got: unknown[] = [];
	let cursor: string | undefined;
	let first: ToolResult | undefined;
	for (let page = 0; page < 100; page++) {
		const result = await call(who, "list_orders", { limit: 25, ...(cursor ? { cursor } : {}) });
		first ??= result;
		if (result.isError) break;
		got.push(...result.structuredContent.orders);
		cursor = result.structuredContent.nextCursor;
		if (!cursor) break;
	}
	check("list_orders (all pages)", first ?? { content: [] }, expectedOrders, got);

	for (const group_by of SUMMARY_BY) {
		const result = await call(who, "get_sales_summary", { group_by, limit: 50 });
		check(`get_sales_summary ${group_by}`, result, await admin(SUMMARY_SQL[group_by], [me.org, null, null, 51]), result.structuredContent?.groups);
		check(`get_sales_summary ${group_by} total`, result, (await admin(SUMMARY_TOTAL_SQL, [me.org, null, null]))[0], result.structuredContent?.total);
	}

	// create_order: it writes only for this company, and the other company's customer or product is "not found", exactly like a missing one.
	const otherEmail = `only-${other.mark[1]!.toLowerCase()}@example.com`;
	const ownEmail = `only-${me.mark[1]!.toLowerCase()}@example.com`;
	const [ownProduct] = await admin("SELECT name FROM sales.products WHERE org_id = $1 AND product_id = 9001", [me.org]);
	const before = { me: Number((await admin("SELECT count(*) AS n FROM sales.orders WHERE org_id = $1", [me.org]))[0]!.n), other: Number((await admin("SELECT count(*) AS n FROM sales.orders WHERE org_id = $1", [other.org]))[0]!.n) };
	const refused = await call(who, "create_order", { customer: otherEmail, items: [{ product: String(ownProduct!.name), quantity: 1 }] });
	if (!refused.isError) violations.push("create_order: accepted the other company's customer");
	const missing = await call(who, "create_order", { customer: "nobody-at-all@example.com", items: [{ product: String(ownProduct!.name), quantity: 1 }] });
	if (refused.content[0]?.text.replace(otherEmail, "<who>") !== missing.content[0]?.text.replace("nobody-at-all@example.com", "<who>")) violations.push("create_order: 'not found' differs between another company's customer and a missing one");
	const otherProduct = `Only ${other.mark} Gadget`;
	const refusedProduct = await call(who, "create_order", { customer: ownEmail, items: [{ product: otherProduct, quantity: 1 }] });
	const missingProduct = await call(who, "create_order", { customer: ownEmail, items: [{ product: "Nothing Like This", quantity: 1 }] });
	if (!refusedProduct.isError || refusedProduct.content[0]?.text.replace(otherProduct, "<what>") !== missingProduct.content[0]?.text.replace("Nothing Like This", "<what>")) violations.push("create_order: 'not found' differs between another company's product and a missing one");
	if (refusedProduct.content[0]?.text.replace(otherProduct, "").includes(other.mark)) violations.push("create_order: the error lists the other company's products");
	const own = await call(who, "create_order", { customer: ownEmail, items: [{ product: String(ownProduct!.name), quantity: 2 }] });
	if (own.isError) violations.push(`create_order: failed for the company's own customer: ${own.content[0]?.text}`);
	const after = { me: Number((await admin("SELECT count(*) AS n FROM sales.orders WHERE org_id = $1", [me.org]))[0]!.n), other: Number((await admin("SELECT count(*) AS n FROM sales.orders WHERE org_id = $1", [other.org]))[0]!.n) };
	if (after.me !== before.me + 1) violations.push(`create_order: expected exactly one new order for the company, found ${after.me - before.me}`);
	if (after.other !== before.other) violations.push("create_order: changed the other company's orders");
	return violations;
}

// ---------- the same questions, for the planted bugs ----------

/** A connection as the connector role that NEVER sets the company: what a query outside forTenant looks like. */
export async function withoutCompany<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	return withRole("connector", async (client) => {
		await client.query("BEGIN READ ONLY");
		try {
			return await work(client);
		} finally {
			await client.query("ROLLBACK");
		}
	});
}

export { inject, LIST_ORDERS_SQL };
export type { Probe };
