-- 0006: row-level security (RLS) on every business table (book lessons 19.8 and 19.9).
--
-- Every query in the tools already says WHERE org_id = $1. That is the first guard. This file adds the second, in the
-- database itself: even a query that forgets its WHERE can only see and write the rows of ONE company, the company set
-- for the current transaction with set_config('app.tenant_id', <company>, true) (see forTenant in src/for-tenant.ts).
--
-- THE POLICY. One per table, for ALL roles (not only the connector role) and ALL commands:
--   USING      which existing rows a SELECT, UPDATE or DELETE may touch.
--   WITH CHECK which rows an INSERT or UPDATE may produce. It is written out, not left to default to USING, so the
--              file says what it means (and a test fails if it ever becomes `true`).
-- current_setting('app.tenant_id', true) returns NULL when nothing was set, and org_id = NULL is never true, so a query
-- with no company set sees NOTHING and can write nothing: the policy FAILS CLOSED.
--
-- FORCE ROW LEVEL SECURITY applies the policy to the table's OWNER too (otherwise the owner would skip it). That is why
-- db/seed.ts and db/copy-demo.ts now set the company the same way. A role with BYPASSRLS, or a superuser, still skips
-- every policy: that is why the connector role (migration 0005) has neither, and why a test reads rolbypassrls.
--
-- Any table a later migration adds to sales or staging must get the same three statements. A test lists every table in
-- those schemas and fails for one without them.

DO $$
DECLARE
	t regclass;
BEGIN
	FOR t IN
		SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p')
		ORDER BY n.nspname, c.relname
	LOOP
		EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
		EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
		EXECUTE format(
			$p$CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC
				USING (org_id = current_setting('app.tenant_id', true))
				WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
			t
		);
	END LOOP;
END
$$;

-- LESSON 19.10: what row-level security does NOT cover.
--
-- TRUNCATE empties a table and ignores every policy. Neither the connector role (never granted it) nor the owner
-- (which owns the tables, so it is revoked from it here) may truncate a business table.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales, staging FROM PUBLIC, stockroom_step6_app;
DO $$
DECLARE
	t regclass;
BEGIN
	FOR t IN
		SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p')
	LOOP
		EXECUTE format('REVOKE TRUNCATE ON %s FROM %I', t, current_user);
	END LOOP;
END
$$;

-- The same list of gaps, checked by test/lesson-19-10.test.ts, not by anything in this file:
--   * no SECURITY DEFINER function (it runs with its owner's rights, so it would skip the policies) the connector can run;
--   * no view the connector can read unless it is security_invoker (a normal view reads as its owner, skipping RLS);
--   * no materialized view the connector can read (RLS does not apply to them at all);
--   * every key, cache entry and log line that names a company starts with it, and no error shows a row.
