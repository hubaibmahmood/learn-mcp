-- Step 10: each company's playbook (sales targets, product terms and sign-off steps).
--
-- The server turns these three texts into the company-playbook skill (src/skills.ts). They are plain data that a company
-- admin writes through update_company_playbook; they are never run, and the skill shows them only as quoted data.
--
-- Like every company table: org_id, row-level security FORCED, and the tenant_isolation policy. A company with no row
-- simply has an empty playbook. The connector role may read, insert and update its own company's row, and never delete one.

CREATE TABLE IF NOT EXISTS control.company_playbook (
	org_id text PRIMARY KEY,
	sales_targets text NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 600),
	product_terms text NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1500),
	sign_off_steps text NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 1500),
	updated_by text NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE control.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.company_playbook FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON control.company_playbook;
CREATE POLICY tenant_isolation ON control.company_playbook AS PERMISSIVE FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL ON control.company_playbook FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON control.company_playbook TO stockroom_step10_app;
