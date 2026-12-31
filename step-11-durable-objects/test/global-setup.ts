import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { applyMigrations } from "../db/runner.ts";

// THE TEST DATABASE IS OWNED BY THE TEST RUN. Before any test, this creates a brand-new, empty Postgres
// database, applies db/migrations/ to it with the same runner you use on Neon, and after the last test it
// drops it. There is no mock: a wrong SQL statement fails here exactly as it would in production.
//
// Where it runs: a Postgres you can create databases and roles on. By default a local one
// (postgres://postgres@127.0.0.1:5432/postgres); set TEST_DATABASE_ADMIN_URL to use another server,
// for example a throwaway Neon branch made for the run (its connection string works the same way).
//
// THREE WAYS IN, because row-level security treats each differently:
//   * the ADMIN is a superuser, so every policy skips it: tests use it to arrange data and to look at what is really there.
//   * the OWNER is a plain role that owns the tables and runs the migrations, like Neon's owner. Row-level security is
//     FORCED on it, so it sees only the company it sets (what db/seed.ts and the migration scripts must cope with).
//   * the CONNECTOR is the Worker's own role, stockroom_step11_app, created by migration 0005 (no BYPASSRLS, no schema changes).
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres@127.0.0.1:5432/postgres";
const migrationsDir = fileURLToPath(new URL("../db/migrations", import.meta.url).href);
const CONNECTOR_ROLE = "stockroom_step11_app";

declare module "vitest" {
	interface ProvidedContext {
		/** Superuser: skips row-level security. For arranging data and checking what is really stored. */
		adminDatabaseUrl: string;
		/** The table owner, a plain role: row-level security is forced on it. */
		ownerDatabaseUrl: string;
		/** The Worker's connector role: what Hyperdrive hands the tools. */
		connectorDatabaseUrl: string;
		/** The same three ways in, for the DEDICATED database (an enterprise company's own database, with the same migrations). */
		dedicatedAdminUrl: string;
		dedicatedOwnerUrl: string;
		dedicatedConnectorUrl: string;
		migrationCount: number;
	}
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const suffix = randomBytes(6).toString("hex");
	const name = `learn_mcp_test_${suffix}`;
	const ownerRole = `lm_owner_${suffix}`;
	const ownerPassword = randomBytes(12).toString("hex");
	const connectorPassword = randomBytes(12).toString("hex");
	const admin = new pg.Client({ connectionString: adminUrl });
	admin.on("error", () => {});
	try {
		await admin.connect();
	} catch (error) {
		throw new Error(
			`The tests need a Postgres they can create a database on, and could not connect to ${new URL(adminUrl).host}: ${error instanceof Error ? error.message : error}. ` +
				"Start a local Postgres, or set TEST_DATABASE_ADMIN_URL to a connection string that may run CREATE DATABASE.",
		);
	}
	// Roles belong to the whole Postgres server, not to one database, so a connector role left by an earlier run (or by
	// step 6's tests, under its old name) would make migrations 0005 and 0007 skip their work. Remove them first.
	for (const stale of ["stockroom_step6_app", "stockroom_step7_app", "stockroom_step8_app", "stockroom_step9_app", "stockroom_step10_app", CONNECTOR_ROLE]) await admin.query(`DROP ROLE IF EXISTS ${stale}`).catch(() => {});
	// CREATEROLE lets the owner run migration 0005 (CREATE ROLE), as neondb_owner can. NOBYPASSRLS is explicit: forced policies apply to it.
	await admin.query(`CREATE ROLE ${ownerRole} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS PASSWORD '${ownerPassword}'`);
	await admin.query(`CREATE DATABASE ${name} OWNER ${ownerRole}`);
	// A second database on the same server for the dedicated tier, owned by the same role, as on Neon.
	const dedicatedName = `${name}_dedicated`;
	await admin.query(`CREATE DATABASE ${dedicatedName} OWNER ${ownerRole}`);

	const urlFor = (user: string, password: string | null, database = name) => {
		const url = new URL(adminUrl);
		url.pathname = `/${database}`;
		url.username = user;
		url.password = password ?? "";
		return url.toString();
	};
	// pgvector before version 0.7 or so can only be installed by a superuser on a plain Postgres. Neon lets the owner do it,
	// so on Neon migration 0012 creates it. Here the admin creates it first and the migration's IF NOT EXISTS skips it.
	for (const database of [name, dedicatedName]) {
		const extension = new pg.Client({ connectionString: urlFor(decodeURIComponent(new URL(adminUrl).username), decodeURIComponent(new URL(adminUrl).password) || null, database) });
		await extension.connect();
		await extension.query("CREATE EXTENSION IF NOT EXISTS vector");
		await extension.end();
	}
	const ownerUrl = urlFor(ownerRole, ownerPassword);
	const client = new pg.Client({ connectionString: ownerUrl });
	client.on("error", () => {});
	await client.connect();
	try {
		const first = await applyMigrations(client, migrationsDir);
		const second = await applyMigrations(client, migrationsDir);
		if (second.applied.length !== 0) throw new Error(`Running the migrations twice applied ${second.applied.join(", ")} again`);
		project.provide("migrationCount", first.applied.length);
	} finally {
		await client.end();
	}
	// The dedicated database gets the very same numbered migrations (what `npm run db:migrate-all` does for each company).
	const dedicatedOwnerUrl = urlFor(ownerRole, ownerPassword, dedicatedName);
	const dedicatedClient = new pg.Client({ connectionString: dedicatedOwnerUrl });
	dedicatedClient.on("error", () => {});
	await dedicatedClient.connect();
	try {
		await applyMigrations(dedicatedClient, migrationsDir);
	} finally {
		await dedicatedClient.end();
	}
	// Like the Neon SQL editor step: the migration creates the role without a password, then you give it one.
	await admin.query(`ALTER ROLE ${CONNECTOR_ROLE} LOGIN PASSWORD '${connectorPassword}'`);

	const adminDbUrl = new URL(adminUrl);
	adminDbUrl.pathname = `/${name}`;
	project.provide("adminDatabaseUrl", adminDbUrl.toString());
	project.provide("ownerDatabaseUrl", ownerUrl);
	project.provide("connectorDatabaseUrl", urlFor(CONNECTOR_ROLE, connectorPassword));
	const dedicatedAdminUrl = new URL(adminUrl);
	dedicatedAdminUrl.pathname = `/${dedicatedName}`;
	project.provide("dedicatedAdminUrl", dedicatedAdminUrl.toString());
	project.provide("dedicatedOwnerUrl", dedicatedOwnerUrl);
	project.provide("dedicatedConnectorUrl", urlFor(CONNECTOR_ROLE, connectorPassword, dedicatedName));

	return async () => {
		await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await admin.query(`DROP DATABASE IF EXISTS ${dedicatedName} WITH (FORCE)`);
		await admin.query(`DROP ROLE IF EXISTS ${ownerRole}`).catch(() => {});
		await admin.query(`DROP ROLE IF EXISTS ${CONNECTOR_ROLE}`).catch(() => {});
		await admin.query("DROP ROLE IF EXISTS stockroom_step6_app").catch(() => {});
		await admin.query("DROP ROLE IF EXISTS stockroom_step7_app").catch(() => {});
		await admin.query("DROP ROLE IF EXISTS stockroom_step8_app").catch(() => {});
		await admin.query("DROP ROLE IF EXISTS stockroom_step9_app").catch(() => {});
		await admin.query("DROP ROLE IF EXISTS stockroom_step10_app").catch(() => {});
		await admin.end();
	};
}
