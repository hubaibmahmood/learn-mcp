import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";

// A small migration runner: it applies the numbered .sql files in a folder, in order, once each,
// and records which ones ran in the schema_migrations table.
//
// WHY OUR OWN, NOT A FRAMEWORK: the migrations ARE the lesson. You can read each file and see the
// next normal form, and the runner is about eighty lines you can read in one sitting. It runs from
// your terminal (and from the tests), never inside the Worker, which only ever reads.
//
// SAFETY: each file runs in ONE transaction together with its own record, so a file either applies
// completely or not at all. A lock stops two runs from applying at the same time. A file that was
// already applied but has since been edited is refused: to change the schema, add a NEW numbered file.

const LOCK_KEY = 5_050_505; // any number, as long as every run uses the same one

export type MigrationResult = { applied: string[]; skipped: string[] };

export type MigrationFile = { name: string; sql: string };

/** The numbered .sql files in a folder, in order. */
export async function readMigrationFiles(dir: string): Promise<MigrationFile[]> {
	const names = (await readdir(dir)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
	return Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(dir, name), "utf8") })));
}

export async function applyMigrations(client: Client, dir: string, log: (message: string) => void = () => {}): Promise<MigrationResult> {
	return applyMigrationFiles(client, await readMigrationFiles(dir), log);
}

/** The same, for files already read (the tests have no disk to read from inside the Workers runtime). */
export async function applyMigrationFiles(client: Client, files: MigrationFile[], log: (message: string) => void = () => {}): Promise<MigrationResult> {
	const result: MigrationResult = { applied: [], skipped: [] };

	// pg_advisory_lock waits for any other run to finish. It belongs to this connection and is released when it ends.
	await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
	try {
		await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
			name text PRIMARY KEY,
			checksum text NOT NULL,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`);
		const done = new Map<string, string>(
			(await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM public.schema_migrations")).rows.map((r) => [r.name, r.checksum]),
		);

		for (const { name, sql } of files) {
			const checksum = createHash("sha256").update(sql).digest("hex");
			const recorded = done.get(name);
			if (recorded !== undefined) {
				if (recorded !== checksum) {
					throw new Error(`Migration ${name} was already applied but its file has changed. Never edit an applied migration: add a new numbered file instead.`);
				}
				result.skipped.push(name);
				continue;
			}
			try {
				await client.query("BEGIN");
				await client.query(sql);
				await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
				await client.query("COMMIT");
			} catch (error) {
				await client.query("ROLLBACK");
				throw new Error(`Migration ${name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
			}
			log(`applied ${name}`);
			result.applied.push(name);
		}
	} finally {
		await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
	}
	return result;
}
