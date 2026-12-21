import { describe, expect, it } from "vitest";
import { lookupPlacement } from "../src/for-tenant";
import { query, withRole } from "./db-helpers";
import { setTenantForTest } from "./tenant-helper";

// control.tenants says which companies are on a dedicated database (migration 0008). A company with no row is shared.

describe("control.tenants and lookupPlacement", () => {
	it("a company with no row is on the shared tier", async () => {
		expect(await lookupPlacement("org_no_row")).toEqual({ tier: "shared", databaseBinding: null });
	});

	it("reads the placement of a dedicated company", async () => {
		await query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('org_big', 'dedicated', 'HYPERDRIVE_BIG')");
		expect(await lookupPlacement("org_big")).toEqual({ tier: "dedicated", databaseBinding: "HYPERDRIVE_BIG" });
		expect(await lookupPlacement("org_small")).toEqual({ tier: "shared", databaseBinding: null });
	});

	it("row-level security lets a company read only its own row", async () => {
		await query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('org_big_two', 'dedicated', 'HYPERDRIVE_BIG_TWO') ON CONFLICT DO NOTHING");
		await withRole("connector", async (client) => {
			await client.query("BEGIN READ ONLY");
			await setTenantForTest(client, "org_big_two");
			const own = await client.query("SELECT org_id FROM control.tenants");
			expect(own.rows).toEqual([{ org_id: "org_big_two" }]);
			await client.query("ROLLBACK");
			await client.query("BEGIN READ ONLY");
			const none = await client.query("SELECT org_id FROM control.tenants");
			expect(none.rows).toEqual([]);
			await client.query("ROLLBACK");
		});
	});

	it("the Worker's role can read the table but never change it", async () => {
		for (const sql of [
			"INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('org_sneaky', 'dedicated', 'X')",
			"UPDATE control.tenants SET tier = 'shared'",
			"DELETE FROM control.tenants",
		]) {
			await withRole("connector", async (client) => {
				await client.query("BEGIN");
				await setTenantForTest(client, "org_big");
				await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
				await client.query("ROLLBACK");
			});
		}
	});

	it("a dedicated company must name a binding and a shared one must not", async () => {
		await expect(query("INSERT INTO control.tenants (org_id, tier) VALUES ('org_bad_one', 'dedicated')")).rejects.toThrow();
		await expect(query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('org_bad_two', 'shared', 'HYPERDRIVE_X')")).rejects.toThrow();
		await expect(query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ('org_bad_three', 'gold', 'X')")).rejects.toThrow();
	});
});
