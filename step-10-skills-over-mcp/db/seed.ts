import pg from "pg";
import { copyDemoSales } from "./copy-demo.ts";

// Run with `npm run db:seed -- <your company id>`. It copies the demo company's sales into your own
// company, so the tools show data when you sign in. Your company id is the `org_id` the whoami tool
// reports. Safe to run once per company: it refuses a company that already has sales.
const orgId = process.argv[2];
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
	console.error("Usage: npm run db:seed -- <company id>   (letters, digits, - and _ only; ask Claude to run whoami to see yours)");
	process.exit(1);
}
const url = process.env.MIGRATE_DATABASE_URL;
if (!url) {
	console.error("MIGRATE_DATABASE_URL is not set. See .db.env.example.");
	process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("database connection error:", error.message));
await client.connect();
try {
	console.log(`Copied ${await copyDemoSales(client, orgId)} rows to ${orgId}.`);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await client.end();
}
