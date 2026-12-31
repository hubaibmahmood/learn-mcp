import { beforeAll, describe, expect, it } from "vitest";
import { arrangeCompanies, caller, realTools, tableViolations, toolViolations, withoutCompany, LIST_ORDERS_SQL, type CallTool } from "./matrix";

// The data matrix (book lesson 19.12): company X against every table and every tool, then company Y the same way.
// "No violations" is only worth something if the matrix FINDS problems when there are some, so the second half plants bugs
// on purpose and requires the matrix to catch each one.
const c = { x: "org_matrix_x", y: "org_matrix_y" };
const X = { org: c.x, mark: "[X]" };
const Y = { org: c.y, mark: "[Y]" };

beforeAll(() => arrangeCompanies(c));

describe("the data matrix on the real database and tools", () => {
	it("finds nothing across every table", async () => {
		expect(await tableViolations(c)).toEqual([]);
	});

	it("finds nothing across every tool, as company X and as company Y", async () => {
		expect(await toolViolations(realTools, X, Y)).toEqual([]);
		expect(await toolViolations(realTools, Y, X)).toEqual([]);
	});
});

describe("planted bugs the matrix must catch", () => {
	it("PLANTED BUG 1: a policy whose WITH CHECK is true lets a row be written for the other company", async () => {
		// A copy of the orders table, in this transaction only, with the policy a careless edit would leave behind.
		const plant = async (client: import("pg").Client) => {
			await client.query("CREATE TABLE sales.orders_probe (LIKE sales.orders INCLUDING ALL)");
			await client.query("ALTER TABLE sales.orders_probe ENABLE ROW LEVEL SECURITY");
			await client.query("ALTER TABLE sales.orders_probe FORCE ROW LEVEL SECURITY");
			await client.query(`CREATE POLICY tenant_isolation ON sales.orders_probe FOR ALL TO PUBLIC
				USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)`);
			// Like every real table, it belongs to the owner role and the connector may read and write it.
			const { owner } = (await client.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()")).rows[0]!;
			await client.query(`ALTER TABLE sales.orders_probe OWNER TO ${owner}`);
			await client.query("GRANT SELECT, INSERT, UPDATE, DELETE ON sales.orders_probe TO stockroom_step11_app");
			await client.query("INSERT INTO sales.orders_probe (org_id, order_id, order_no, customer_id, ordered_on) VALUES ($1, 1, 'P-1', 1, '2026-01-01'), ($2, 1, 'P-1', 1, '2026-01-01')", [c.x, c.y]);
		};
		const caught = await tableViolations(c, plant);
		expect(caught.length).toBeGreaterThan(0);
		expect(caught.some((v) => v.startsWith("sales.orders_probe") && /WITH CHECK/.test(v))).toBe(true);
		expect(caught.some((v) => v.startsWith("sales.orders_probe") && /insert a row for company Y/.test(v))).toBe(true);
		// ...and the real tables are not what it complained about.
		expect(caught.filter((v) => !v.startsWith("sales.orders_probe"))).toEqual([]);
		// REMOVED: the plant lived in a transaction that was rolled back, so the matrix is clean again.
		expect(await tableViolations(c)).toEqual([]);
	});

	it("PLANTED BUG 2: a tool query that runs outside forTenant (no company set) is caught, because it returns nothing for the company's own data", async () => {
		const outside: CallTool = async (who, name, args) => {
			if (name !== "list_orders") return realTools(who, name, args);
			// The tool's own SQL, run on the connector role WITHOUT forTenant: no set_config, so row-level security fails closed.
			const rows = await withoutCompany(async (client) => (await client.query(LIST_ORDERS_SQL, [who.orgId, null, null, null, null, null, null, 26])).rows);
			const orders = rows.map((r) => ({ orderId: r.order_id, orderNo: r.order_no, orderedOn: r.ordered_on, customer: r.customer, city: r.city, items: r.items, lines: r.lines, total: r.total }));
			return { content: [{ text: `${orders.length} order(s)` }], structuredContent: { orders } };
		};
		const caught = await toolViolations(outside, X, Y);
		expect(caught).toEqual(["list_orders (all pages): the answer differs from the company's own data"]);
		// REMOVED: with the real tool back, nothing is left to find.
		expect(await toolViolations(realTools, X, Y)).toEqual([]);
		// It failed CLOSED: the buggy query leaked nothing of Y's, it just saw nothing at all.
		const rows = await withoutCompany(async (client) => (await client.query(LIST_ORDERS_SQL, [c.x, null, null, null, null, null, null, 26])).rows);
		expect(rows).toEqual([]);
		void caller;
	});
});
