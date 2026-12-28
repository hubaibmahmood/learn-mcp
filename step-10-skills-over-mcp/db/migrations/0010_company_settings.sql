-- Step 7: each company's settings (currency, fiscal year start, sales threshold).
--
-- One row per company, in the same database as the company's other data (shared or dedicated), under the same rules as every
-- company table: org_id, row-level security FORCED, and the tenant_isolation policy. A company with no row uses the defaults
-- in src/settings.ts, so nothing has to be seeded. The connector role may read, insert and update its own company's row;
-- it can never delete one, and it can never see another company's.

CREATE TABLE IF NOT EXISTS control.company_settings (
	org_id text PRIMARY KEY,
	currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
	fiscal_year_start_month smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	sales_threshold numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
	updated_by text NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE control.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON control.company_settings;
CREATE POLICY tenant_isolation ON control.company_settings AS PERMISSIVE FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL ON control.company_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON control.company_settings TO stockroom_step7_app;
