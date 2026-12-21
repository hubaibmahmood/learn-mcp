import { env } from "cloudflare:test";
import { migrationStatements } from "../helpers";
import { seedCompany, seedDedicatedCompany, withDb, withDedicatedDb } from "../db-helpers";
import { connectTo, registerApp, signUp, type Person } from "./connect";
import type pg from "pg";

// TWO COMPANIES, built the way a real deployment would have them:
//   * A is on the SHARED tier: its rows are in the shared database, under row-level security.
//   * B is on the DEDICATED tier: control.tenants names its own database, and its rows are ONLY there.
// Each has a signed-in admin with a real token, and a marker customer, product and order that exist for that company alone,
// so any call that returns a marker is a leak, and any call that should return one but doesn't is a broken positive control.

export type Company = {
	label: "A" | "B";
	orgId: string;
	person: Person;
	token: string;
	clientId: string;
	/** Strings that exist only in this company's data. Seeing one in another company's answer is a leak. */
	secrets: { customer: string; email: string; product: string; orderNo: string; orderId: number; memberEmail: string };
};

export type World = { a: Company; b: Company };

async function plantMarkers(client: pg.Client, orgId: string, label: string) {
	const [{ category_id: categoryId }] = (await client.query("SELECT category_id FROM sales.categories WHERE org_id = $1 ORDER BY category_id LIMIT 1", [orgId])).rows as { category_id: number }[];
	const [{ product_id: baseProduct }] = (await client.query("SELECT product_id FROM sales.products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [orgId])).rows as { product_id: number }[];
	// A superuser skips row-level security, so no company needs to be set to arrange the data.
	await client.query("INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES ($1, 9001, $2, $3, 'Karachi')", [orgId, `${label}-ONLY Ltd`, `${label.toLowerCase()}-only@example.com`]);
	await client.query("INSERT INTO sales.products (org_id, product_id, category_id, name, list_price) VALUES ($1, 9001, $2, $3, 99.50)", [orgId, categoryId, `${label}-ONLY Widget`]);
	await client.query("INSERT INTO sales.orders (org_id, order_id, order_no, customer_id, ordered_on) VALUES ($1, 9001, $2, 9001, current_date)", [orgId, `MARK-${label}`]);
	await client.query("INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9001, 9001, 3, 99.50), ($1, 9001, $2, 1, 10.00)", [orgId, baseProduct]);
}

let building: Promise<World> | undefined;

/** Builds both companies once per test file. */
export function buildWorld(): Promise<World> {
	building ??= (async () => {
		for (const statement of migrationStatements) await env.DB.prepare(statement).run();
		// Sign-ups first: the first request makes Better Auth register this server as an OAuth resource, which an app needs.
		const ann = await signUp("ann.admin@example.com");
		const bea = await signUp("bea.boss@example.com");
		const clientId = await registerApp();
		const aOrg = ann.personalOrgId;
		const bOrg = bea.personalOrgId;

		await seedCompany(aOrg);
		await withDb((client) => plantMarkers(client, aOrg, "A"));
		await seedDedicatedCompany(bOrg);
		await withDedicatedDb((client) => plantMarkers(client, bOrg, "B"));
		// B is the enterprise company: the router will send its requests to the dedicated database.
		await withDb((client) => client.query("INSERT INTO control.tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [bOrg]));

		const company = (label: "A" | "B", orgId: string, person: Person, token: string): Company => ({
			label, orgId, person, token, clientId,
			secrets: { customer: `${label}-ONLY Ltd`, email: `${label.toLowerCase()}-only@example.com`, product: `${label}-ONLY Widget`, orderNo: `MARK-${label}`, orderId: 9001, memberEmail: person.email },
		});
		return {
			a: company("A", aOrg, ann, await connectTo(ann, clientId, aOrg)),
			b: company("B", bOrg, bea, await connectTo(bea, clientId, bOrg)),
		};
	})();
	return building;
}

/** Every string that belongs to `victim` alone: if any appears in what someone else was told, that is a leak. */
export const secretsOf = (victim: Company): string[] => [victim.orgId, ...Object.values(victim.secrets).filter((v): v is string => typeof v === "string")];

/** The names of the markers as they appear in answers. Order numbers repeat between companies, so only text counts. */
export const leaks = (text: string, victim: Company): string[] => secretsOf(victim).filter((s) => text.includes(s));
