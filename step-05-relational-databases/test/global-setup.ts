import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { applyMigrations } from "../db/runner.ts";

// THE TEST DATABASE IS OWNED BY THE TEST RUN. Before any test, this creates a brand-new, empty Postgres
// database, applies db/migrations/ to it with the same runner you use on Neon, and after the last test it
// drops it. There is no mock: a wrong SQL statement fails here exactly as it would in production.
//
// Where it runs: a Postgres you can create databases on. By default a local one
// (postgres://postgres@127.0.0.1:5432/postgres); set TEST_DATABASE_ADMIN_URL to use another server,
// for example a throwaway Neon branch made for the run (its connection string works the same way).
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres@127.0.0.1:5432/postgres";
const migrationsDir = fileURLToPath(new URL("../db/migrations", import.meta.url).href);

declare module "vitest" {
	interface ProvidedContext {
		databaseUrl: string;
		migrationCount: number;
	}
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const name = `learn_mcp_test_${randomBytes(6).toString("hex")}`;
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
	await admin.query(`CREATE DATABASE ${name}`);

	const url = new URL(adminUrl);
	url.pathname = `/${name}`;
	const client = new pg.Client({ connectionString: url.toString() });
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
	project.provide("databaseUrl", url.toString());

	return async () => {
		await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await admin.end();
	};
}
