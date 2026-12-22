import type pg from "pg";

// What forTenant does after BEGIN, for tests that run a query by hand as the connector role.
export const setTenantForTest = (client: pg.Client, orgId: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
