import { describe, expect, it } from "vitest";
import pg from "pg";
import { inject } from "vitest";
import { fleetFailed, migrateFleet } from "../db/fleet.ts";
import type { MigrationFile } from "../db/runner.ts";
import { query, withDb } from "./db-helpers";

// `npm run db:migrate-all`: the same migrations on the shared database and on every dedicated company's database.
// Each case registers a dedicated company in control.tenants, then runs the fleet with the owner connection strings the
// way .db.env provides them.

// Inside the Workers runtime there is no disk to read, so the numbered files come in as text, exactly as the runner would read them.
const raw = import.meta.glob("../db/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const migrations: MigrationFile[] = Object.keys(raw).sort().map((path) => ({ name: path.split("/").pop()!, sql: raw[path]! }));
const MIGRATIONS = 16;

const sharedUrl = () => inject("ownerDatabaseUrl");
const dedicatedUrl = () => inject("dedicatedOwnerUrl");

async function register(orgId: string, binding: string) {
	await query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2) ON CONFLICT DO NOTHING", [orgId, binding]);
}

describe("migrateFleet", () => {
	it("reads all sixteen migration files", () => {
		expect(migrations).toHaveLength(MIGRATIONS);
	});

	it("lists every dedicated company from the shared database (the owner sees all of them) and finds each already up to date", async () => {
		await register("org_fleet_one", "HYPERDRIVE_FLEET_ONE");
		await register("org_fleet_two", "HYPERDRIVE_FLEET_TWO");
		const results = await migrateFleet({
			sharedUrl: sharedUrl(),
			urlForBinding: () => dedicatedUrl(), // other test files register their own dedicated companies in the same run
			migrations,
		});
		const names = results.map((r) => r.database);
		expect(names).toContain("shared");
		expect(names).toContain("HYPERDRIVE_FLEET_ONE");
		expect(names).toContain("HYPERDRIVE_FLEET_TWO");
		expect(fleetFailed(results)).toBe(false);
		for (const r of results) {
			expect(r.applied, r.database).toEqual([]);
			expect(r.skipped, r.database).toHaveLength(MIGRATIONS);
		}
	});

	it("brings a brand-new dedicated database to the same version, and a second run applies nothing", async () => {
		const fresh = `learn_mcp_fleet_${Date.now().toString(36)}`;
		const owner = new URL(dedicatedUrl()).username;
		await withDb((admin) => admin.query(`CREATE DATABASE ${fresh} OWNER ${owner}`));
		try {
			// As in global-setup: on a plain Postgres an admin installs pgvector; on Neon the owner can.
			const admin = new URL(inject("adminDatabaseUrl"));
			admin.pathname = `/${fresh}`;
			const extension = new pg.Client({ connectionString: admin.toString() });
			extension.on("error", () => {});
			await extension.connect();
			await extension.query("CREATE EXTENSION vector");
			await extension.end();
			const url = new URL(dedicatedUrl());
			url.pathname = `/${fresh}`;
			await register("org_fleet_new", "HYPERDRIVE_FLEET_NEW");
			const run = () => migrateFleet({ sharedUrl: sharedUrl(), urlForBinding: (b) => (b === "HYPERDRIVE_FLEET_NEW" ? url.toString() : dedicatedUrl()), migrations });
			const first = await run();
			const added = first.find((r) => r.database === "HYPERDRIVE_FLEET_NEW")!;
			expect(added.error).toBeUndefined();
			expect(added.applied).toHaveLength(MIGRATIONS);
			expect(first.find((r) => r.database === "shared")!.applied).toEqual([]);
			expect(fleetFailed(first)).toBe(false);
			expect(fleetFailed(await run())).toBe(false);
			expect((await run()).find((r) => r.database === "HYPERDRIVE_FLEET_NEW")!.applied).toEqual([]);

			// The connector role works in the new database exactly as in the others (migration 0009).
			const grants = new pg.Client({ connectionString: (() => { const u = new URL(inject("adminDatabaseUrl")); u.pathname = `/${fresh}`; return u.toString(); })() });
			grants.on("error", () => {}); // a closed socket after end() is not a failure
			await grants.connect();
			try {
				const { rows } = await grants.query("SELECT has_table_privilege('stockroom_step10_app', 'sales.orders', 'INSERT') AS insert_ok, has_table_privilege('stockroom_step10_app', 'sales.orders', 'TRUNCATE') AS truncate_ok, has_table_privilege('stockroom_step10_app', 'control.tenants', 'SELECT') AS tenants_ok, has_table_privilege('stockroom_step10_app', 'control.tenants', 'INSERT') AS tenants_write");
				expect(rows[0]).toEqual({ insert_ok: true, truncate_ok: false, tenants_ok: true, tenants_write: false });
			} finally {
				await grants.end();
			}
		} finally {
			await withDb((admin) => admin.query(`DROP DATABASE IF EXISTS ${fresh} WITH (FORCE)`));
		}
	});

	it("reports a dedicated company with no connection string, and still migrates the others", async () => {
		await register("org_fleet_unset", "HYPERDRIVE_FLEET_UNSET");
		const results = await migrateFleet({ sharedUrl: sharedUrl(), urlForBinding: (b) => (b === "HYPERDRIVE_FLEET_UNSET" ? undefined : dedicatedUrl()), migrations });
		const unset = results.find((r) => r.database === "HYPERDRIVE_FLEET_UNSET")!;
		expect(unset.error).toContain("MIGRATE_DATABASE_URL_HYPERDRIVE_FLEET_UNSET is not set");
		expect(results.find((r) => r.database === "HYPERDRIVE_FLEET_ONE")!.error).toBeUndefined();
		expect(fleetFailed(results)).toBe(true);
	});

	it("reports a database that can't be reached, keeps going, and never prints a password", async () => {
		const results = await migrateFleet({
			sharedUrl: sharedUrl(),
			urlForBinding: (b) => (b === "HYPERDRIVE_FLEET_ONE" ? "postgres://nobody:secretpw@127.0.0.1:5432/nothing" : dedicatedUrl()),
			migrations,
		});
		const broken = results.find((r) => r.database === "HYPERDRIVE_FLEET_ONE")!;
		expect(broken.error).toBeDefined();
		expect(JSON.stringify(results)).not.toContain("secretpw");
		expect(results.find((r) => r.database === "HYPERDRIVE_FLEET_TWO")!.error).toBeUndefined();
		expect(fleetFailed(results)).toBe(true);
	});

	it("stops after the shared database fails, because the list of dedicated databases lives there", async () => {
		const results = await migrateFleet({ sharedUrl: "postgres://nobody:secretpw@127.0.0.1:5432/nothing", urlForBinding: () => dedicatedUrl(), migrations });
		expect(results).toHaveLength(1);
		expect(results[0]!.database).toBe("shared");
		expect(results[0]!.error).toBeDefined();
	});
});
