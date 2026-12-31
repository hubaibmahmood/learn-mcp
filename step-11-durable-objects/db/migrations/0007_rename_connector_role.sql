-- Step 7 renames the connector role from stockroom_step6_app to stockroom_step7_app, so each step has its own role.
-- Migrations 0005 and 0006 stay exactly as step 6 applied them (an applied migration must never change), and this
-- new file does the rename. A rename keeps the role's privileges, so every grant and revoke made for it still holds.
-- It is safe to run twice, and it does nothing on a branch where the role was already renamed by hand.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step6_app')
		AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step7_app') THEN
		ALTER ROLE stockroom_step6_app RENAME TO stockroom_step7_app;
	END IF;
END
$$;
