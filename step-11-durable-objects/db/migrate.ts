import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "./runner.ts";

// Run with `npm run db:migrate`. It connects as the database OWNER with MIGRATE_DATABASE_URL, read
// from the git-ignored file .db.env (copy .db.env.example) or from the environment. The Worker never
// uses this string: it holds its own DATABASE_URL secret.
const url = process.env.MIGRATE_DATABASE_URL;
if (!url) {
	console.error("MIGRATE_DATABASE_URL is not set. Copy .db.env.example to .db.env and put the Neon connection string for the branch you are migrating in it.");
	process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("database connection error:", error.message));
await client.connect();
try {
	const host = new URL(url).host;
	console.log(`Migrating ${host}`);
	const { applied, skipped } = await applyMigrations(client, fileURLToPath(new URL("./migrations", import.meta.url).href), console.log);
	console.log(applied.length ? `Done: ${applied.length} applied, ${skipped.length} already applied.` : `Nothing to do: all ${skipped.length} migrations already applied.`);
} finally {
	await client.end();
}
