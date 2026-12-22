import { describe, expect, it } from "vitest";
import { copyDemoSales } from "../db/copy-demo";
import { query, withDb, withRole } from "./db-helpers";

// Row-level security itself (book lessons 19.8 and 19.9): the policies, FORCE, failing closed, and the company living for ONE
// transaction. The data matrix (tenant-matrix.test.ts) then tries every table and tool from another company.
const TABLES = [
	"staging.flat_sales", "staging.flat_sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_items_2nf",
	"sales.customers", "sales.categories", "sales.products", "sales.orders", "sales.order_items",
	"sales.policy_documents", "sales.policy_passages",
];

describe("the policies", () => {
	it("every business table has RLS enabled and forced, and one policy for all roles that checks org_id in USING and WITH CHECK", async () => {
		const tables = await query<{ name: string; rls: boolean; forced: boolean }>(
			"SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p') ORDER BY 1",
		);
		expect(tables.map((t) => t.name).sort()).toEqual([...TABLES].sort());
		for (const t of tables) expect(t, t.name).toMatchObject({ rls: true, forced: true });
		const policies = await query<{ table: string; cmd: string; roles: string[]; qual: string; with_check: string }>("SELECT schemaname || '.' || tablename AS table, cmd, roles::text[] AS roles, qual, with_check FROM pg_policies WHERE schemaname IN ('sales', 'staging')");
		expect(policies).toHaveLength(TABLES.length);
		for (const p of policies) {
			expect(p.cmd).toBe("ALL");
			expect(p.roles).toEqual(["public"]);
			expect(p.qual).toContain("app.tenant_id");
			expect(p.with_check).toContain("app.tenant_id");
			expect(p.with_check.trim().toLowerCase()).not.toBe("true");
		}
	});
});

describe("failing closed, and FORCE", () => {
	it("with no company set, the connector AND the owner see nothing in any table", async () => {
		for (const role of ["connector", "owner"] as const) {
			await withRole(role, async (client) => {
				for (const table of TABLES) expect(Number((await client.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n), `${role} ${table}`).toBe(0);
				await client.query("BEGIN");
				await client.query("SELECT set_config('app.tenant_id', '', true)");
				expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders")).rows[0].n)).toBe(0);
				await client.query("ROLLBACK");
			});
		}
		// The data is really there: only the superuser, which skips policies, can see it.
		expect((await query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = 'org_demo'"))[0]!.n).toBeGreaterThan(0);
	});

	it("the owner is held to the policies too, because they are FORCED: it cannot write without a company, or for another one", async () => {
		await withRole("owner", async (client) => {
			const code = async (sql: string) => {
				await client.query("BEGIN");
				try {
					await client.query(sql);
					return "allowed";
				} catch (error) {
					return (error as { code?: string }).code;
				} finally {
					await client.query("ROLLBACK");
				}
			};
			const insert = "INSERT INTO sales.categories (org_id, category_id, name) VALUES ('org_forced', 1, 'Planted')";
			expect(await code(insert)).toBe("42501");
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', 'org_other', true)");
			expect(await client.query(insert).then(() => "allowed", (e) => (e as { code?: string }).code)).toBe("42501");
			await client.query("ROLLBACK");
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', 'org_forced', true)");
			await client.query(insert);
			await client.query("ROLLBACK");
		});
	});

	it("the seed script (copyDemoSales) works for the owner because it sets the company; it writes only the company it is given", async () => {
		const copied = await withRole("owner", (client) => copyDemoSales(client, "org_seeded_by_owner"));
		expect(copied).toBeGreaterThan(100);
		for (const table of TABLES) {
			const [real] = await query<{ target: number; source: number }>(`SELECT count(*) FILTER (WHERE org_id = 'org_seeded_by_owner')::int AS target, count(*) FILTER (WHERE org_id = 'org_demo')::int AS source FROM ${table}`);
			expect(real!.target, table).toBe(real!.source);
		}
		await expect(withRole("owner", (client) => copyDemoSales(client, "org_seeded_by_owner"))).rejects.toThrow("already has sales");
		// A failed copy leaves nothing behind: the whole thing is one transaction.
		await expect(withRole("owner", (client) => copyDemoSales(client, "org_never_seeded", "org_does_not_exist"))).resolves.toBe(0);
		await withDb(async (client) => {
			expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders WHERE org_id = 'org_never_seeded'")).rows[0].n)).toBe(0);
		});
	});
});

describe("one company per transaction (lesson 19.9)", () => {
	it("set_config(..., true) ends with the transaction, so a pooled connection never carries a company to the next caller", async () => {
		await withRole("connector", async (client) => {
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', 'org_demo', true)");
			expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders")).rows[0].n)).toBeGreaterThan(0);
			await client.query("COMMIT");
			// The same connection, the next caller: nothing is left.
			expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders")).rows[0].n)).toBe(0);
			expect((await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v ?? "").toBe("");
		});
	});

	it("...whereas the session-wide form (false, or a plain SET) WOULD leak to the next caller, which is why forTenant never uses it", async () => {
		await withRole("connector", async (client) => {
			await client.query("SELECT set_config('app.tenant_id', 'org_demo', false)");
			await client.query("BEGIN");
			await client.query("COMMIT");
			expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders")).rows[0].n)).toBeGreaterThan(0);
		});
	});

	it("a rolled-back transaction forgets its company too", async () => {
		await withRole("connector", async (client) => {
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', 'org_demo', true)");
			await client.query("ROLLBACK");
			expect(Number((await client.query("SELECT count(*) AS n FROM sales.orders")).rows[0].n)).toBe(0);
		});
	});
});
