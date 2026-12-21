import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { arrangeCompanies, caller, CONNECTOR_ROLE } from "./matrix";
import { query, withDb, withRole } from "./db-helpers";
import { callToolAs } from "./helpers";

// What row-level security does NOT cover (book lesson 19.10), one test per gap.
const c = { x: "org_gap_x", y: "org_gap_y" };
const x = caller(c.x);

beforeAll(async () => {
	await arrangeCompanies(c);
	await withDb(async (client) => {
		// A trap: a row whose database error message quotes a value. The tool must not log it or show it.
		await client.query(`CREATE FUNCTION public.fail_on_888() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.quantity = 888 THEN RAISE EXCEPTION 'planted failure for customer Zebra-Secret-888'; END IF; RETURN NEW; END $$`);
		await client.query("CREATE TRIGGER fail_on_888 BEFORE INSERT ON sales.order_items FOR EACH ROW EXECUTE FUNCTION public.fail_on_888()");
	});
});

afterAll(async () => {
	await withDb(async (client) => {
		await client.query("DROP TRIGGER IF EXISTS fail_on_888 ON sales.order_items");
		await client.query("DROP FUNCTION IF EXISTS public.fail_on_888()");
	});
});

// Everything the connector could reach that would skip a policy: SECURITY DEFINER functions, views that read as their owner,
// materialized views. Run against the real database, and (below) against planted examples to prove it can find them.
async function gapViolations(client: pg.Client): Promise<string[]> {
	const found: string[] = [];
	const definers = await client.query<{ name: string }>(
		`SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		 WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_%' AND has_function_privilege($1, p.oid, 'EXECUTE')`,
		[CONNECTOR_ROLE],
	);
	for (const r of definers.rows) found.push(`${r.name} is SECURITY DEFINER and the connector can run it`);
	const views = await client.query<{ name: string; kind: string; invoker: boolean }>(
		`SELECT n.nspname || '.' || c.relname AS name, c.relkind AS kind, coalesce(c.reloptions @> ARRAY['security_invoker=true'], false) AS invoker
		 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_%'
		 AND has_table_privilege($1, c.oid, 'SELECT')`,
		[CONNECTOR_ROLE],
	);
	for (const r of views.rows) {
		if (r.kind === "m") found.push(`${r.name} is a materialized view the connector can read (row-level security does not apply to it)`);
		else if (!r.invoker) found.push(`${r.name} is a view that is not security_invoker, so it reads as its owner and skips the policies`);
	}
	return found;
}

describe("lesson 19.10: the gaps row-level security leaves", () => {
	it("neither the connector nor the owner may TRUNCATE any business table (TRUNCATE ignores policies)", async () => {
		const [{ owner }] = await query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()");
		const rows = await query<{ table: string; connector: boolean; owner: boolean }>(
			`SELECT n.nspname || '.' || c.relname AS "table", has_table_privilege($1, c.oid, 'TRUNCATE') AS connector, has_table_privilege($2, c.oid, 'TRUNCATE') AS owner
			 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p')`,
			[CONNECTOR_ROLE, owner],
		);
		expect(rows.length).toBeGreaterThanOrEqual(10);
		for (const r of rows) expect(r, r.table).toMatchObject({ connector: false, owner: false });
		// And really refused when tried, by both.
		for (const role of ["connector", "owner"] as const) {
			const code = await withRole(role, (client) => client.query("TRUNCATE sales.orders CASCADE").then(() => "allowed", (e) => (e as { code?: string }).code));
			expect(code, role).toBe("42501");
		}
	});

	it("the connector cannot reach a SECURITY DEFINER function, a view that is not security_invoker, or a materialized view", async () => {
		expect(await withDb(gapViolations)).toEqual([]);
	});

	it("...and the check does find each of them when one is planted (then removes it)", async () => {
		const found = await withDb(async (client) => {
			await client.query("BEGIN");
			try {
				await client.query("CREATE FUNCTION public.everything() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM sales.orders'");
				await client.query("GRANT EXECUTE ON FUNCTION public.everything() TO PUBLIC");
				await client.query("CREATE VIEW public.all_orders AS SELECT * FROM sales.orders");
				await client.query(`GRANT SELECT ON public.all_orders TO ${CONNECTOR_ROLE}`);
				await client.query("CREATE MATERIALIZED VIEW public.order_totals AS SELECT org_id, count(*) AS n FROM sales.orders GROUP BY org_id");
				await client.query(`GRANT SELECT ON public.order_totals TO ${CONNECTOR_ROLE}`);
				// A safe one, which must NOT be reported.
				await client.query("CREATE VIEW public.safe_orders WITH (security_invoker = true) AS SELECT * FROM sales.orders");
				await client.query(`GRANT SELECT ON public.safe_orders TO ${CONNECTOR_ROLE}`);
				return await gapViolations(client);
			} finally {
				await client.query("ROLLBACK");
			}
		});
		expect(found).toHaveLength(3);
		expect(found.join("\n")).toMatch(/public\.everything is SECURITY DEFINER/);
		expect(found.join("\n")).toMatch(/public\.all_orders is a view that is not security_invoker/);
		expect(found.join("\n")).toMatch(/public\.order_totals is a materialized view/);
		expect(found.join("\n")).not.toMatch(/safe_orders/);
		expect(await withDb(gapViolations)).toEqual([]);
	});

	it("a planted view that skips the policies really would leak, which is why the check exists", async () => {
		const leaked = await withDb(async (client) => {
			await client.query("BEGIN");
			try {
				await client.query("CREATE VIEW public.all_orders AS SELECT * FROM sales.orders");
				await client.query(`GRANT SELECT ON public.all_orders TO ${CONNECTOR_ROLE}`);
				await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
				await client.query("SELECT set_config('app.tenant_id', $1, true)", [c.x]);
				return Number((await client.query("SELECT count(*) AS n FROM public.all_orders WHERE org_id = $1", [c.y])).rows[0].n);
			} finally {
				await client.query("ROLLBACK");
			}
		});
		expect(leaked).toBeGreaterThan(0);
	});

	it("'not found' reads the same whether the row is missing or belongs to another company", async () => {
		const own = "only-x@example.com";
		const theirs = "only-y@example.com";
		const missing = "nobody-here@example.com";
		const a = await callToolAs(x, "create_order", { customer: theirs, items: [{ product: "Only [X] Gadget", quantity: 1 }] });
		const b = await callToolAs(x, "create_order", { customer: missing, items: [{ product: "Only [X] Gadget", quantity: 1 }] });
		expect(a.isError).toBe(true);
		expect(a.content[0]!.text.replace(theirs, "<who>")).toBe(b.content[0]!.text.replace(missing, "<who>"));
		const p1 = await callToolAs(x, "create_order", { customer: own, items: [{ product: "Only [Y] Gadget", quantity: 1 }] });
		const p2 = await callToolAs(x, "create_order", { customer: own, items: [{ product: "No Such Gadget", quantity: 1 }] });
		expect(p1.isError).toBe(true);
		expect(p1.content[0]!.text.replace("Only [Y] Gadget", "<what>")).toBe(p2.content[0]!.text.replace("No Such Gadget", "<what>"));
		// A list_orders cursor from the other company, or a made-up one, is the same kind of "nothing", never "that belongs to someone else".
		const first = await callToolAs(caller(c.y), "list_orders", { limit: 1 });
		const withCursor = await callToolAs(x, "list_orders", { limit: 2, cursor: "bm90LWEtcmVhbC1jdXJzb3I" });
		expect(first.structuredContent.orders).toHaveLength(1);
		expect(withCursor.isError).toBe(true);
		expect(withCursor.content[0]!.text).not.toMatch(/company|belongs|another/i);
	});

	it("keeps rows out of logs and out of errors", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await callToolAs(x, "create_order", { customer: "only-x@example.com", items: [{ product: "Only [X] Gadget", quantity: 888 }] });
			expect(result.isError).toBe(true);
			expect(result.content[0]!.text).toContain("could not answer");
			const everything = JSON.stringify([result, spy.mock.calls]);
			expect(everything).not.toContain("Zebra-Secret-888");
			expect(everything).not.toContain("planted failure");
			expect(everything).not.toContain("only-x@example.com");
			// It does log THAT something failed, so you can find it: the kind of error and its Postgres code, nothing else.
			expect(spy).toHaveBeenCalled();
			expect(String(spy.mock.calls.at(-1)?.[1])).toMatch(/^\w+(?: \(\w{5}\))?$/);
		} finally {
			spy.mockRestore();
		}
	});

	it("a database connection string never appears in an error", async () => {
		const { env } = await import("./helpers");
		const hyperdrive = env as unknown as { HYPERDRIVE: { connectionString: string } };
		const real = hyperdrive.HYPERDRIVE;
		hyperdrive.HYPERDRIVE = { connectionString: "postgres://nobody:secretpw@127.0.0.1:1/none" };
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await callToolAs(x, "list_orders", {});
			expect(result.isError).toBe(true);
			expect(JSON.stringify([result, spy.mock.calls])).not.toContain("secretpw");
		} finally {
			hyperdrive.HYPERDRIVE = real;
			spy.mockRestore();
		}
	});
});
