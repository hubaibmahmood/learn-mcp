import { beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { inject } from "vitest";
import { dedicatedQuery, query, seedCompany, seedDedicatedCompany } from "../db-helpers";
import { setTenantForTest } from "../tenant-helper";

// A QUERY WITH ITS WHERE CLAUSE REMOVED. If a tool forgot `WHERE org_id = $1`, row-level security is the last guard. These
// run raw SQL as the Worker's own role (the connector, no BYPASSRLS) with the company set the way forTenant sets it, and
// read, change and delete EVERY table with no filter at all. They run against the shared database and the dedicated one,
// each holding two companies, so a missing policy in either place shows up.

const databases = [
	{ name: "shared database", url: () => inject("connectorDatabaseUrl"), admin: query, orgs: ["org_rls_s1", "org_rls_s2"], seed: seedCompany },
	{ name: "dedicated database", url: () => inject("dedicatedConnectorUrl"), admin: dedicatedQuery, orgs: ["org_rls_d1", "org_rls_d2"], seed: seedDedicatedCompany },
];

async function asConnector<T>(url: string, orgId: string | null, work: (client: pg.Client) => Promise<T>, options: { rollback?: boolean } = {}): Promise<T> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", () => {});
	await client.connect();
	try {
		await client.query("BEGIN");
		if (orgId !== null) await setTenantForTest(client, orgId);
		const result = await work(client);
		await client.query(options.rollback === false ? "COMMIT" : "ROLLBACK");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		await client.end().catch(() => {});
	}
}

describe.each(databases)("$name", ({ url, admin, orgs, seed }) => {
	const [mine, theirs] = orgs as [string, string];

	beforeAll(async () => {
		await seed(mine);
		await seed(theirs);
		for (const org of orgs) await admin("INSERT INTO control.company_settings (org_id, updated_by) VALUES ($1, 'test') ON CONFLICT DO NOTHING", [org]);
		for (const org of orgs) await admin("INSERT INTO control.company_playbook (org_id, updated_by) VALUES ($1, 'test') ON CONFLICT DO NOTHING", [org]);
		for (const org of orgs) await admin("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ($1, 'shared', NULL) ON CONFLICT DO NOTHING", [org]);
	});

	const tables = async () => (await admin<{ name: string }>("SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('sales', 'staging', 'control') AND c.relkind IN ('r', 'p') ORDER BY 1")).map((r) => r.name);

	it("finds every table of the three schemas, so none can be skipped", async () => {
		const names = await tables();
		expect(names.length).toBeGreaterThanOrEqual(11);
		expect(names).toEqual(expect.arrayContaining(["sales.orders", "sales.customers", "staging.flat_sales", "control.tenants"]));
	});

	it("SELECT * on every table with no WHERE returns only the company that is set", async () => {
		for (const table of await tables()) {
			const total = (await admin<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id IN ($1, $2)`, [mine, theirs]))[0]!.n;
			if (table !== "control.tenants") expect(total, `${table} holds both companies`).toBeGreaterThan(0);
			for (const [me, other] of [[mine, theirs], [theirs, mine]] as const) {
				const rows = await asConnector(url(), me, async (c) => (await c.query<{ org_id: string }>(`SELECT org_id FROM ${table}`)).rows).catch((error: Error) => {
					// The connector may not read every table (it has no right to), which is also a refusal.
					expect(error.message, table).toMatch(/permission denied/);
					return [] as { org_id: string }[];
				});
				const orgIds = new Set(rows.map((r) => r.org_id));
				expect(orgIds.has(other), `${table} as ${me} returned ${other}'s rows`).toBe(false);
				for (const id of orgIds) expect(id, `${table} as ${me}`).toBe(me);
			}
		}
	});

	it("with no company set, or a company that doesn't exist, or one made of SQL, every table is empty", async () => {
		for (const org of [null, "org_nobody", "' OR '1'='1", `${mine}' OR org_id <> '`, "", " "]) {
			for (const table of await tables()) {
				const n = await asConnector(url(), org, async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n).catch(() => 0);
				expect(n, `${table} with company ${JSON.stringify(org)}`).toBe(0);
			}
		}
	});

	it("can't write a row for the other company, whatever the WHERE says", async () => {
		const before = (await admin<{ n: number }>("SELECT count(*)::int AS n FROM sales.customers WHERE org_id = $1", [theirs]))[0]!.n;
		await expect(asConnector(url(), mine, (c) => c.query("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ($1, 99001, 'Planted', 'planted@example.com', 'X')", [theirs]))).rejects.toThrow(/row-level security/);
		// Updates and deletes with no WHERE at all touch only the caller's own rows ...
		const changed = await asConnector(url(), mine, (c) => c.query("UPDATE sales.customers SET city = 'Hijacked'"));
		expect(changed.rowCount).toBe((await admin<{ n: number }>("SELECT count(*)::int AS n FROM sales.customers WHERE org_id = $1", [mine]))[0]!.n);
		// ... so the other company's rows are exactly as they were.
		expect((await admin<{ n: number }>("SELECT count(*)::int AS n FROM sales.customers WHERE org_id = $1 AND city = 'Hijacked'", [theirs]))[0]!.n).toBe(0);
		expect((await admin<{ n: number }>("SELECT count(*)::int AS n FROM sales.customers WHERE org_id = $1", [theirs]))[0]!.n).toBe(before);
		// Moving a row to the other company is refused too.
		await expect(asConnector(url(), mine, (c) => c.query("UPDATE sales.customers SET org_id = $1", [theirs]))).rejects.toThrow(/row-level security/);
		const deleted = await asConnector(url(), theirs, (c) => c.query("DELETE FROM sales.order_items"));
		expect(deleted.rowCount).toBeGreaterThan(0); // its own, rolled back below ...
		expect((await admin<{ n: number }>("SELECT count(*)::int AS n FROM sales.order_items WHERE org_id = $1", [mine]))[0]!.n).toBeGreaterThan(0); // ... and never the other's
	});

	it("can't empty a table: TRUNCATE is refused, and the company can't change the tenants table at all", async () => {
		await expect(asConnector(url(), mine, (c) => c.query("TRUNCATE sales.orders CASCADE"))).rejects.toThrow(/permission denied/);
		await expect(asConnector(url(), mine, (c) => c.query("UPDATE control.tenants SET tier = 'dedicated', database_binding = 'HYPERDRIVE_ENTERPRISE'"))).rejects.toThrow(/permission denied/);
		await expect(asConnector(url(), mine, (c) => c.query("DELETE FROM control.tenants"))).rejects.toThrow(/permission denied/);
	});

	it("can't turn row-level security off or step into another role", async () => {
		const seen = await asConnector(url(), mine, async (c) => {
			await c.query("SET row_security = off").catch(() => {});
			return (await c.query<{ org_id: string }>("SELECT DISTINCT org_id FROM sales.orders")).rows.map((r) => r.org_id);
		}).catch(() => [] as string[]);
		expect(seen.filter((id) => id !== mine)).toEqual([]);
		await expect(asConnector(url(), mine, (c) => c.query("ALTER TABLE sales.orders DISABLE ROW LEVEL SECURITY"))).rejects.toThrow(/must be owner|permission denied/);
		await expect(asConnector(url(), mine, (c) => c.query("SET ROLE postgres"))).rejects.toThrow(/permission denied/);
	});
});

describe("the two databases are really separate", () => {
	it("a company that lives in the shared database has no rows in the dedicated one, and the reverse", async () => {
		const [sharedOrg] = databases[0]!.orgs as [string];
		const [dedicatedOrg] = databases[1]!.orgs as [string];
		const inDedicated = await asConnector(inject("dedicatedConnectorUrl"), sharedOrg, async (c) => (await c.query("SELECT 1 FROM sales.orders")).rowCount);
		const inShared = await asConnector(inject("connectorDatabaseUrl"), dedicatedOrg, async (c) => (await c.query("SELECT 1 FROM sales.orders")).rowCount);
		expect(inDedicated).toBe(0);
		expect(inShared).toBe(0);
	});
});

// Row-level security trusts the company setting: a connection that says "I am company B" sees B. The guard is that nothing
// but the router ever says so, and that it says it from the verified token. So no other source file may set it.
const sources = import.meta.glob("../../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("only the router sets the company for a transaction", () => {
	it("no source file except src/db.ts mentions set_config or app.tenant_id", () => {
		const offenders = Object.entries(sources).filter(([file, source]) => !file.endsWith("/db.ts") && /set_config|app\.tenant_id/.test(source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "")));
		expect(offenders.map(([file]) => file)).toEqual([]);
	});
});
