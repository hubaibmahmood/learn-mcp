-- 0005: the connector role, the only database role the Worker uses.
--
-- TWO ROLES, TWO JOBS.
--   * The OWNER role (neondb_owner on Neon) runs migrations like this one, from your computer. It owns the
--     tables and can change the schema, so the Worker must never hold its password.
--   * stockroom_step6_app, created here, is the CONNECTOR role the Worker connects as (through Hyperdrive). It can read
--     and write business rows and nothing else: no CREATE, ALTER, DROP or TRUNCATE, no superuser rights.
--
-- WHY IN SQL AND NOT IN THE NEON CONSOLE: a role made in the console, the API or the CLI joins neon_superuser,
-- which carries BYPASSRLS, so every row-level security policy (step 6, migration 0006) would be skipped. A role made
-- by CREATE ROLE gets only what it is granted. NOBYPASSRLS is written out so the file says what it means, and
-- test/roles.test.ts fails if the role ever has it.
--
-- NO PASSWORD HERE: a password in a migration lands in git and in query logs. The role is created NOLOGIN. You give it
-- a password once, in the Neon SQL editor, with ALTER ROLE stockroom_step6_app LOGIN PASSWORD (see the step 6 notes).

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step6_app') THEN
		CREATE ROLE stockroom_step6_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
	END IF;
END
$$;

-- Connect, and see the two schemas. USAGE lets the role look inside a schema; it does NOT let it create anything there.
DO $$
BEGIN
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_step6_app', current_database());
END
$$;
GRANT USAGE ON SCHEMA sales, staging TO stockroom_step6_app;

-- Read and write business rows. No TRUNCATE (it skips row-level security), no REFERENCES or TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sales TO stockroom_step6_app;
-- The flat spreadsheet and the intermediate forms are teaching material the compare_designs tool reads.
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_step6_app;

-- Tables a later migration adds to these schemas are not readable until that migration grants them on purpose.
