-- Step 7: make the same migrations work for a DEDICATED company's database, and let the owner see every company.
--
-- 1. The owner must be able to list every dedicated company (db/fleet.ts reads control.tenants to know which databases
--    to migrate). With row-level security FORCED the owner sees only the company it sets, so FORCE is removed from this
--    one table. The policy still applies to every role that does not own it: the Worker's connector role reads
--    only its own company's row, and has no right to write.
--
-- 2. A dedicated database is a second database on the same Neon server, and roles belong to the whole server. Migration
--    0005 only creates a role when none exists, and migration 0007 only renames when the new name is free, so in a second
--    database the connector role stockroom_step7_app already exists and 0005 grants its rights to a stray
--    stockroom_step6_app instead. These statements give stockroom_step7_app, in THIS database, exactly the rights it has in
--    the shared one. They change nothing where it already has them, so they are safe to run everywhere.
--
-- 3. Then the stray stockroom_step6_app role is removed if it exists, so only one connector role is left.

ALTER TABLE control.tenants NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_step7_app', current_database());
END
$$;
GRANT USAGE ON SCHEMA sales, staging, control TO stockroom_step7_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sales TO stockroom_step7_app;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_step7_app;
GRANT SELECT ON control.tenants TO stockroom_step7_app;
-- TRUNCATE skips row-level security, so the connector never gets it (lesson 19.10, as in migration 0006).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales, staging FROM PUBLIC, stockroom_step7_app;

DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step6_app') THEN
		BEGIN
			DROP OWNED BY stockroom_step6_app;
			DROP ROLE stockroom_step6_app;
		EXCEPTION WHEN insufficient_privilege OR dependent_objects_still_exist THEN
			-- Not ours to remove (it still holds rights in another database, or this role may not drop it). It is NOLOGIN
			-- and has no members, so leaving it is harmless; remove it by hand once nothing uses it.
			RAISE NOTICE 'left role stockroom_step6_app in place';
		END;
	END IF;
END
$$;
