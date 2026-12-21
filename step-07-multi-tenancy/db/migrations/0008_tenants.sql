-- Step 7: which kind of database holds each company's data.
--
-- control.tenants has one row per company that is NOT on the default. A company with no row is on the shared tables
-- (tier 'shared'). A dedicated company (an enterprise client with its own Neon database) has a row naming the Worker
-- binding of its own Hyperdrive config, so the router in src/for-tenant.ts can reach its database.
--
-- It lives in its own schema, "control", because it is not business data: the sales and staging schemas stay exactly
-- the tables the business-data tests expect. It still follows the same rules as every company table: org_id, row-level
-- security FORCED, and the same policy, so a company can only ever read its own row. The router reads it after setting
-- the company for the transaction, like any other query. The connector role may only SELECT: rows are written by the
-- owner (a migration or an onboarding script), never by the Worker.

CREATE SCHEMA IF NOT EXISTS control;

CREATE TABLE IF NOT EXISTS control.tenants (
	org_id text PRIMARY KEY,
	tier text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
	-- The name of the Hyperdrive binding in cloudflare.config.ts, e.g. HYPERDRIVE_ACME. Required for 'dedicated', forbidden for 'shared'.
	database_binding text,
	created_at timestamptz NOT NULL DEFAULT now(),
	CHECK ((tier = 'dedicated') = (database_binding IS NOT NULL))
);

ALTER TABLE control.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON control.tenants;
CREATE POLICY tenant_isolation ON control.tenants AS PERMISSIVE FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL ON SCHEMA control FROM PUBLIC;
REVOKE ALL ON control.tenants FROM PUBLIC;
GRANT USAGE ON SCHEMA control TO stockroom_step7_app;
GRANT SELECT ON control.tenants TO stockroom_step7_app;
