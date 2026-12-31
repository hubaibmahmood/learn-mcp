import { describe, expect, inject, it } from "vitest";
import { query, seedCompany, withDb } from "./db-helpers";

// These tests run against a REAL Postgres database created for this test run (see global-setup.ts):
// the migrations, the constraints and the data are checked by Postgres itself, not by a mock.

describe("migrations", () => {
	it("were applied once each and recorded (the second run in global-setup applied nothing)", async () => {
		const rows = await query<{ name: string }>("SELECT name FROM public.schema_migrations ORDER BY name");
		expect(rows).toHaveLength(inject("migrationCount"));
		expect(rows.map((r) => r.name)).toEqual([
			"0001_flat_sales_staging.sql",
			"0002_first_normal_form.sql",
			"0003_second_normal_form.sql",
			"0004_third_normal_form.sql",
			"0005_connector_role.sql",
			"0006_row_level_security.sql",
			"0007_rename_connector_role.sql",
			"0008_tenants.sql",
			"0009_dedicated_databases.sql",
			"0010_company_settings.sql",
			"0011_rename_connector_role.sql",
			"0012_semantic_search.sql",
			"0013_vector_indexes.sql",
			"0014_rename_connector_role.sql",
			"0015_rename_connector_role.sql",
			"0016_company_playbook.sql",
			"0017_rename_connector_role.sql",
		]);
	});
});

describe("the normal forms keep every fact", () => {
	it("1NF: no cell holds several values, and the spreadsheet's crammed rows were split", async () => {
		const [crammed] = await query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales WHERE product_name LIKE '%; %'");
		expect(crammed!.n).toBeGreaterThan(0);
		const [left] = await query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales_1nf WHERE product_name LIKE '%;%'");
		expect(left!.n).toBe(0);
		// Splitting makes MORE rows, never fewer.
		const [counts] = await query<{ before: number; after: number }>(
			"SELECT (SELECT count(*) FROM staging.flat_sales)::int AS before, (SELECT count(*) FROM staging.flat_sales_1nf)::int AS after",
		);
		expect(counts!.after).toBeGreaterThan(counts!.before);
	});

	it("3NF: revenue from the normalized tables equals revenue from the flat table", async () => {
		const [flat] = await query<{ total: string }>("SELECT sum(quantity * unit_price)::text AS total FROM staging.flat_sales_1nf WHERE org_id = 'org_demo'");
		const [normalized] = await query<{ total: string }>("SELECT sum(quantity * unit_price)::text AS total FROM sales.order_items WHERE org_id = 'org_demo'");
		expect(normalized!.total).toBe(flat!.total);
	});

	it("3NF: each customer is stored once with one city, even though the spreadsheet gave one two cities", async () => {
		const flat = await query("SELECT customer_email FROM staging.flat_sales_1nf WHERE org_id = 'org_demo' GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1");
		expect(flat).toHaveLength(1);
		const clean = await query("SELECT email FROM sales.customers WHERE org_id = 'org_demo' GROUP BY email HAVING count(*) > 1");
		expect(clean).toHaveLength(0);
		const [ayesha] = await query<{ city: string }>("SELECT city FROM sales.customers WHERE org_id = 'org_demo' AND email = 'ayesha@example.com'");
		expect(ayesha!.city).toBeTruthy();
	});

	it("keeps unit_price on order_items on purpose: it differs from the product's list price", async () => {
		const [row] = await query<{ n: number }>(
			`SELECT count(*)::int AS n FROM sales.order_items i JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			 WHERE i.org_id = 'org_demo' AND i.unit_price <> p.list_price`,
		);
		expect(row!.n).toBeGreaterThan(0);
	});
});

describe("constraints reject bad data", () => {
	const fails = (sql: string, params: unknown[] = []) => withDb((client) => client.query(sql, params)).then(() => "accepted", (e: Error) => e.message);

	it("a foreign key cannot point at another company's row", async () => {
		// org_demo's order 1 exists; a row for company org_intruder pointing at it must be refused.
		const message = await fails("INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_intruder', 1, 1, 1, 1)");
		expect(message).toContain("violates foreign key constraint");
	});

	it("quantity must be positive", async () => {
		const message = await fails("INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_demo', 1, 1, 0, 1)");
		expect(message).toMatch(/violates (check|foreign key|unique|primary)/);
		const check = await fails("INSERT INTO staging.flat_sales_1nf VALUES ('x','SO-x','2025-01-01','n','a@b.c','c','p','cat',1,0)");
		expect(check).toContain("violates check constraint");
	});

	it("two customers cannot share an email within a company", async () => {
		const message = await fails("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ('org_demo', 9999, 'Copy', 'ayesha@example.com', 'X')");
		expect(message).toContain("violates unique constraint");
	});

	it("an email must look like an email", async () => {
		const message = await fails("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ('org_demo', 9998, 'No Mail', 'nope', 'X')");
		expect(message).toContain("violates check constraint");
	});
});

describe("seeding a company", () => {
	it("copies the demo sales to another company, and refuses a second time", async () => {
		const copied = await seedCompany("org_seeded");
		expect(copied).toBeGreaterThan(0);
		const [a, b] = await Promise.all([
			query<{ n: number }>("SELECT count(*)::int AS n FROM sales.order_items WHERE org_id = 'org_demo'"),
			query<{ n: number }>("SELECT count(*)::int AS n FROM sales.order_items WHERE org_id = 'org_seeded'"),
		]);
		expect(b[0]!.n).toBe(a[0]!.n);
		await expect(seedCompany("org_seeded")).rejects.toThrow("already has sales");
	});
});
