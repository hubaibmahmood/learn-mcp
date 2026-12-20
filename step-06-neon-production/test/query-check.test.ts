import { beforeAll, describe, expect, it } from "vitest";
import { ANOMALY_SQL, FLAT_QUESTION_NAMES, FLAT_QUESTIONS, LIST_ORDERS_SQL, QUESTION_NAMES, QUESTIONS, SUMMARY_BY, SUMMARY_SQL, SUMMARY_TOTAL_SQL } from "../src/queries";
import { query, withDb } from "./db-helpers";
import { arrangeCompanies, tableViolations, toolViolations, realTools, withoutCompany } from "./matrix";
import { connectionProblems, sqlLiterals, unfilteredTables } from "./query-check";
import { withRole } from "./db-helpers";
import { setTenantForTest } from "./tenant-helper";

// PLANTED BUG 3: a tool query with no org_id in its WHERE clause.
// Row-level security still hides the other company's rows, so the data matrix passes. These checks of the queries themselves do not.
const c = { x: "org_check_x", y: "org_check_y" };
const X = { org: c.x, mark: "[X]" };
const Y = { org: c.y, mark: "[Y]" };

beforeAll(() => arrangeCompanies(c));

const sources = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

// Runs a query as the connector with the company set (what a tool does) and as a superuser (no row-level security), and returns both.
async function bothWays(sql: string, params: unknown[]) {
	const scoped = await withRole("connector", async (client) => {
		await client.query("BEGIN READ ONLY");
		await setTenantForTest(client, c.x);
		try {
			return (await client.query(sql, params)).rows;
		} finally {
			await client.query("ROLLBACK");
		}
	});
	const bypass = await query(sql, params);
	const key = (rows: Record<string, unknown>[]) => rows.map((r) => JSON.stringify(r)).sort();
	return { scoped: key(scoped), bypass: key(bypass) };
}

// The planted bug: the list query with its company filter taken out. $1 is still used so it runs.
const UNFILTERED_LIST_SQL = LIST_ORDERS_SQL.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL");

describe("the real queries", () => {
	it("every business table a tool reads is filtered by org_id (static check of the source)", () => {
		const files = Object.entries(sources);
		expect(files.length).toBeGreaterThan(5);
		let checked = 0;
		for (const [file, source] of files) {
			for (const sql of sqlLiterals(source)) {
				checked++;
				expect(unfilteredTables(sql), `${file}: ${sql.slice(0, 80).replace(/\s+/g, " ")}`).toEqual([]);
			}
		}
		// Make sure the scan really found the queries: the ten questions, three flat ones, list, summary and create_order's lookups.
		expect(checked).toBeGreaterThan(20);
	});

	it("nothing but forTenant opens a database connection (static check of the source)", () => {
		for (const [file, source] of Object.entries(sources)) expect(connectionProblems(file, source), file).toEqual([]);
	});

	it("give the same answer with and without row-level security, so none depends on it to stay in its company (bypass check)", async () => {
		const runs: [string, string, unknown[]][] = [
			...QUESTION_NAMES.map((q): [string, string, unknown[]] => [`question ${q}`, QUESTIONS[q].sql, [c.x, 10]]),
			...FLAT_QUESTION_NAMES.map((q): [string, string, unknown[]] => [`flat ${q}`, FLAT_QUESTIONS[q], [c.x, 10]]),
			["customersWithSeveralCities", ANOMALY_SQL.customersWithSeveralCities, [c.x]],
			["multiProductRows", ANOMALY_SQL.multiProductRows, [c.x]],
			["rowsPerCustomer", ANOMALY_SQL.rowsPerCustomer, [c.x]],
			["list_orders", LIST_ORDERS_SQL, [c.x, null, null, null, null, null, null, 25]],
			...SUMMARY_BY.map((g): [string, string, unknown[]] => [`summary ${g}`, SUMMARY_SQL[g], [c.x, null, null, 50]]),
			["summary total", SUMMARY_TOTAL_SQL, [c.x, null, null]],
		];
		for (const [label, sql, params] of runs) {
			const { scoped, bypass } = await bothWays(sql, params);
			expect(scoped.length, `${label} returned nothing for the company`).toBeGreaterThan(0);
			expect(scoped, label).toEqual(bypass);
		}
	});
});

describe("PLANTED BUG 3: a query with no org_id in its WHERE clause", () => {
	it("the data matrix cannot see it, because row-level security still hides the other company's rows", async () => {
		expect(UNFILTERED_LIST_SQL).not.toEqual(LIST_ORDERS_SQL);
		// As a tool would run it (company X set), the buggy query returns exactly what the correct one returns: nothing of Y's.
		const buggy = await withRole("connector", async (client) => {
			await client.query("BEGIN READ ONLY");
			await setTenantForTest(client, c.x);
			try {
				return (await client.query(UNFILTERED_LIST_SQL, [c.x, null, null, null, null, null, null, 25])).rows;
			} finally {
				await client.query("ROLLBACK");
			}
		});
		const correct = (await bothWays(LIST_ORDERS_SQL, [c.x, null, null, null, null, null, null, 25])).scoped;
		expect(buggy.map((r) => JSON.stringify(r)).sort()).toEqual(correct);
		expect(JSON.stringify(buggy)).not.toContain("[Y]");
		// So the matrix over the real tables and tools reports nothing either.
		expect(await tableViolations(c)).toEqual([]);
		expect(await toolViolations(realTools, X, Y)).toEqual([]);
		void withDb;
		void withoutCompany;
	});

	it("the static check catches it", () => {
		expect(unfilteredTables(LIST_ORDERS_SQL)).toEqual([]);
		const problems = unfilteredTables(UNFILTERED_LIST_SQL);
		expect(problems).toContain("the query never compares org_id with the company parameter ($1)");
	});

	it("the bypass check catches it: without row-level security the same query returns the other company's orders too", async () => {
		const { scoped, bypass } = await bothWays(UNFILTERED_LIST_SQL, [c.x, null, null, null, null, null, null, 25]);
		expect(bypass).not.toEqual(scoped);
		expect(JSON.stringify(bypass)).toContain("[Y]");
		// REMOVED: the real query passes the same check.
		const ok = await bothWays(LIST_ORDERS_SQL, [c.x, null, null, null, null, null, null, 25]);
		expect(ok.bypass).toEqual(ok.scoped);
	});

	it("the static check also catches a single table or a join that leaves its company out, and a connection outside forTenant", () => {
		expect(unfilteredTables("SELECT * FROM sales.orders WHERE order_no = $1")).not.toEqual([]);
		expect(unfilteredTables("SELECT * FROM sales.orders o JOIN sales.customers cu ON cu.customer_id = o.customer_id WHERE o.org_id = $1")).toEqual(["sales.customers cu is not filtered or joined by org_id"]);
		expect(unfilteredTables("SELECT * FROM sales.orders WHERE org_id = $1")).toEqual([]);
		expect(connectionProblems("src/rogue.ts", 'import pg from "pg"; const c = new pg.Client({});')).toHaveLength(2);
		expect(connectionProblems("src/rogue.ts", 'import { withTenantTransaction } from "./db";')).toEqual(["calls withTenantTransaction directly instead of forTenant"]);
	});
});
