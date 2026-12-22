import { fileURLToPath } from "node:url";
import { fleetFailed, migrateFleet } from "./fleet.ts";
import { readMigrationFiles } from "./runner.ts";

// Run with `npm run db:migrate-all`. Applies db/migrations/ to the shared database and to every dedicated company's own
// database, from your computer. It reads MIGRATE_DATABASE_URL (the shared database) and one MIGRATE_DATABASE_URL_<BINDING>
// per dedicated company from the git-ignored .db.env. The Worker never reads these: it reaches every database through Hyperdrive.
const sharedUrl = process.env.MIGRATE_DATABASE_URL;
if (!sharedUrl) {
	console.error("MIGRATE_DATABASE_URL is not set. Copy .db.env.example to .db.env and put the OWNER connection string of the shared database in it.");
	process.exit(1);
}

const results = await migrateFleet({
	sharedUrl,
	urlForBinding: (binding) => process.env[`MIGRATE_DATABASE_URL_${binding}`],
	migrations: await readMigrationFiles(fileURLToPath(new URL("./migrations", import.meta.url).href)),
	log: console.log,
});

console.log("");
for (const r of results) {
	const state = r.error ? `FAILED: ${r.error}` : r.applied.length ? `${r.applied.length} applied, ${r.skipped.length} already applied` : `up to date (${r.skipped.length} migrations)`;
	console.log(`${r.database.padEnd(28)} ${r.host.padEnd(52)} ${state}`);
}
if (fleetFailed(results)) {
	console.error("\nAt least one database is NOT on the latest schema. Fix the error above and run this again: it only applies what is missing.");
	process.exit(1);
}
