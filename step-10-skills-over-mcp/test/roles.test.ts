import { describe, expect, it } from "vitest";
import { query, withDb } from "./db-helpers";

// The Worker connects as stockroom_step10_app, never as the owner that runs migrations. These tests read the role's
// attributes and privileges straight from Postgres, so a change to migration 0005 that weakens it fails here.

type RoleRow = {
	rolsuper: boolean;
	rolbypassrls: boolean;
	rolcreatedb: boolean;
	rolcreaterole: boolean;
	rolreplication: boolean;
};

describe("the connector role stockroom_step10_app", () => {
	it("exists and has no BYPASSRLS (a role with it skips every row-level security policy)", async () => {
		const rows = await query<RoleRow>("SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = 'stockroom_step10_app'");
		expect(rows).toHaveLength(1);
		expect(rows[0]!.rolbypassrls).toBe(false);
	});

	it("has no administrator rights and belongs to no other role (such as neon_superuser)", async () => {
		const [role] = await query<RoleRow>("SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = 'stockroom_step10_app'");
		expect(role).toMatchObject({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
		const memberships = await query("SELECT 1 FROM pg_auth_members WHERE member = 'stockroom_step10_app'::regrole");
		expect(memberships).toEqual([]);
	});

	it("can read and write business rows but cannot change the schema or truncate", async () => {
		const [grants] = await query<Record<string, boolean>>(`SELECT
			has_table_privilege('stockroom_step10_app', 'sales.orders', 'SELECT') AS can_select,
			has_table_privilege('stockroom_step10_app', 'sales.orders', 'INSERT') AS can_insert,
			has_table_privilege('stockroom_step10_app', 'sales.orders', 'UPDATE') AS can_update,
			has_table_privilege('stockroom_step10_app', 'sales.orders', 'DELETE') AS can_delete,
			has_table_privilege('stockroom_step10_app', 'sales.orders', 'TRUNCATE') AS can_truncate,
			has_schema_privilege('stockroom_step10_app', 'sales', 'CREATE') AS can_create_in_sales,
			has_schema_privilege('stockroom_step10_app', 'staging', 'CREATE') AS can_create_in_staging,
			has_schema_privilege('stockroom_step10_app', 'public', 'CREATE') AS can_create_in_public,
			has_database_privilege('stockroom_step10_app', current_database(), 'CREATE') AS can_create_schemas`);
		expect(grants).toMatchObject({ can_select: true, can_insert: true, can_update: true, can_delete: true });
		expect(grants).toMatchObject({
			can_truncate: false,
			can_create_in_sales: false,
			can_create_in_staging: false,
			can_create_in_public: false,
			can_create_schemas: false,
		});
	});

	it("really is refused when it tries to change the schema or truncate (checked by acting as the role)", async () => {
		await withDb(async (client) => {
			const attempt = async (sql: string) => {
				await client.query("BEGIN");
				try {
					await client.query("SET LOCAL ROLE stockroom_step10_app");
					await client.query(sql);
					return "allowed";
				} catch (error) {
					return (error as { code?: string }).code;
				} finally {
					await client.query("ROLLBACK");
				}
			};
			expect(await attempt("SELECT count(*) FROM sales.orders")).toBe("allowed");
			// 42501 = insufficient_privilege
			expect(await attempt("CREATE TABLE sales.sneaky (id int)")).toBe("42501");
			expect(await attempt("ALTER TABLE sales.orders ADD COLUMN sneaky int")).toBe("42501");
			expect(await attempt("DROP TABLE sales.orders")).toBe("42501");
			expect(await attempt("TRUNCATE sales.orders")).toBe("42501");
			expect(await attempt("SELECT * FROM public.schema_migrations")).toBe("42501");
		});
	});
});
