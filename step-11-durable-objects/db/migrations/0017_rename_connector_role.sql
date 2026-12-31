-- Step 11 renames the connector role from stockroom_step10_app to stockroom_step11_app, so each step has its own role.
-- Migrations 0005 to 0016 stay exactly as earlier steps applied them (an applied migration must never change), and this
-- new file does the rename. A rename keeps the role's privileges, so every grant and revoke made for it still holds.
-- It is safe to run twice, and it does nothing on a branch where the role was already renamed by hand.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step10_app')
		AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step11_app') THEN
		ALTER ROLE stockroom_step10_app RENAME TO stockroom_step11_app;
	END IF;
END
$$;

-- Roles belong to the whole Neon server, so in a NEW dedicated database the renamed role already exists but this
-- database has not granted it anything (migrations 0005 to 0016 granted rights to the old names). These statements give
-- stockroom_step11_app, in THIS database, exactly the rights it has in the shared one. They change nothing where it
-- already has them.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step11_app') THEN
		CREATE ROLE stockroom_step11_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
	END IF;
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_step11_app', current_database());
END
$$;
GRANT USAGE ON SCHEMA sales, staging, control TO stockroom_step11_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sales TO stockroom_step11_app;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_step11_app;
GRANT SELECT ON control.tenants TO stockroom_step11_app;
GRANT SELECT, INSERT, UPDATE ON control.company_settings TO stockroom_step11_app;
GRANT SELECT, INSERT, UPDATE ON control.company_playbook TO stockroom_step11_app;
-- TRUNCATE skips row-level security, so the connector never gets it (lesson 19.10, as in migration 0006).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales, staging FROM PUBLIC, stockroom_step11_app;

-- Remove a stray old connector role left in this database, if any, so only one connector role is left.
DO $$
DECLARE old_role text;
BEGIN
	FOREACH old_role IN ARRAY ARRAY['stockroom_step10_app', 'stockroom_step9_app', 'stockroom_step8_app', 'stockroom_step7_app', 'stockroom_step6_app'] LOOP
		IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = old_role) THEN
			BEGIN
				EXECUTE format('DROP OWNED BY %I', old_role);
				EXECUTE format('DROP ROLE %I', old_role);
			EXCEPTION WHEN insufficient_privilege OR dependent_objects_still_exist THEN
				RAISE NOTICE 'left role % in place', old_role;
			END;
		END IF;
	END LOOP;
END
$$;
