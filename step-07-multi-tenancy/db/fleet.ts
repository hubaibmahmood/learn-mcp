import pg from "pg";
import { applyMigrationFiles, type MigrationFile } from "./runner.ts";

// MIGRATE EVERY TENANT DATABASE. The same numbered files in db/migrations/ run on the shared database and on every
// dedicated company's own database, so every company is on the same schema version.
//
// How it knows which databases exist: the shared database lists them. Each dedicated company has a row in
// control.tenants (tier 'dedicated') naming its Hyperdrive binding, for example HYPERDRIVE_ENTERPRISE. The owner
// connection string of that company's database is read from the environment variable MIGRATE_DATABASE_URL_<BINDING>,
// for example MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE, kept in the git-ignored .db.env like the shared one.
//
// A dedicated company with no connection string, or whose migration fails, is REPORTED as failed, and the others still
// run. A company left on an old version is a bug, so the script exits with an error if any database failed.

export type DatabaseResult = {
	/** "shared", or the binding name of a dedicated database. */
	database: string;
	/** The server it ran on. Never the whole connection string: that holds a password. */
	host: string;
	applied: string[];
	skipped: string[];
	error?: string;
};

export type FleetOptions = {
	/** Owner connection string of the shared database. */
	sharedUrl: string;
	/** Owner connection string of a dedicated database, by binding name, or undefined when it isn't set. */
	urlForBinding: (binding: string) => string | undefined;
	/** The numbered migration files, as read by readMigrationFiles (db/runner.ts). */
	migrations: MigrationFile[];
	log?: (message: string) => void;
};

async function migrateOne(database: string, url: string, migrations: MigrationFile[], log: (message: string) => void): Promise<DatabaseResult> {
	const host = new URL(url).host;
	const result: DatabaseResult = { database, host, applied: [], skipped: [] };
	const client = new pg.Client({ connectionString: url });
	client.on("error", () => {});
	try {
		await client.connect();
		const { applied, skipped } = await applyMigrationFiles(client, migrations, (message) => log(`  [${database}] ${message}`));
		result.applied = applied;
		result.skipped = skipped;
	} catch (error) {
		result.error = error instanceof Error ? error.message : String(error);
	} finally {
		await client.end().catch(() => {});
	}
	return result;
}

/** The bindings of every dedicated company, read from the shared database. One database is migrated once even if several companies use it. */
async function dedicatedBindings(sharedUrl: string): Promise<string[]> {
	const client = new pg.Client({ connectionString: sharedUrl });
	client.on("error", () => {});
	await client.connect();
	try {
		const rows = await client.query<{ database_binding: string }>("SELECT DISTINCT database_binding FROM control.tenants WHERE tier = 'dedicated' ORDER BY database_binding");
		return rows.rows.map((r) => r.database_binding);
	} finally {
		await client.end().catch(() => {});
	}
}

export async function migrateFleet(options: FleetOptions): Promise<DatabaseResult[]> {
	const log = options.log ?? (() => {});
	const results: DatabaseResult[] = [];

	// The shared database first: it holds the list of dedicated ones, and a migration may add to that list's table.
	log("shared database");
	const shared = await migrateOne("shared", options.sharedUrl, options.migrations, log);
	results.push(shared);
	if (shared.error) return results; // without the shared database we can't know which others exist

	let bindings: string[];
	try {
		bindings = await dedicatedBindings(options.sharedUrl);
	} catch (error) {
		results.push({ database: "(list of dedicated databases)", host: new URL(options.sharedUrl).host, applied: [], skipped: [], error: error instanceof Error ? error.message : String(error) });
		return results;
	}
	for (const binding of bindings) {
		log(`dedicated database ${binding}`);
		const url = options.urlForBinding(binding);
		if (!url) {
			results.push({ database: binding, host: "(unknown)", applied: [], skipped: [], error: `MIGRATE_DATABASE_URL_${binding} is not set, so this database was not migrated` });
			continue;
		}
		results.push(await migrateOne(binding, url, options.migrations, log));
	}
	return results;
}

export const fleetFailed = (results: DatabaseResult[]) => results.some((r) => r.error);
