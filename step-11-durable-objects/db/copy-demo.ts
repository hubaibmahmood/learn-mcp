import type { Client } from "pg";
import { setTenant } from "../src/db.ts";

// Copies every table of the demo company, parents before children, in one transaction.
//
// ROW-LEVEL SECURITY (migration 0006) is FORCED on these tables, so even the owner running this script sees and writes
// only the company set for the current transaction. A single INSERT ... SELECT can't read one company and write another,
// so each table is copied in two steps: set the SOURCE company and read its rows into one JSON value, then set the TARGET
// company and write them. A row written for any company other than the one set is refused by the policy's WITH CHECK.
export async function copyDemoSales(client: Client, target: string, source = "org_demo"): Promise<number> {
	// table -> its columns, WITHOUT org_id and without row_id (generated).
	const tables: [string, string[]][] = [
		["staging.flat_sales", ["order_no", "order_date", "customer_name", "customer_email", "customer_city", "product_name", "category", "unit_price", "quantity"]],
		["staging.flat_sales_1nf", ["order_no", "order_date", "customer_name", "customer_email", "customer_city", "product_name", "category", "unit_price", "quantity"]],
		["staging.orders_2nf", ["order_no", "order_date", "customer_name", "customer_email", "customer_city"]],
		["staging.products_2nf", ["product_name", "category"]],
		["staging.order_items_2nf", ["order_no", "product_name", "quantity", "unit_price"]],
		["sales.customers", ["customer_id", "name", "email", "city"]],
		["sales.categories", ["category_id", "name"]],
		["sales.products", ["product_id", "category_id", "name", "list_price", "description"]],
		["sales.orders", ["order_id", "order_no", "customer_id", "ordered_on"]],
		["sales.order_items", ["order_id", "product_id", "quantity", "unit_price"]],
	];
	let copied = 0;
	await client.query("BEGIN");
	try {
		await setTenant(client, target);
		const existing = await client.query("SELECT 1 FROM sales.orders WHERE org_id = $1 LIMIT 1", [target]);
		if (existing.rowCount) throw new Error(`Company ${target} already has sales. Nothing copied.`);
		for (const [table, columns] of tables) {
			const list = columns.join(", ");
			await setTenant(client, source);
			const rows = await client.query<{ rows: unknown[] }>(`SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) AS rows FROM ${table} t WHERE org_id = $1`, [source]);
			await setTenant(client, target);
			const result = await client.query(`INSERT INTO ${table} (org_id, ${list}) SELECT $1, ${list} FROM jsonb_populate_recordset(NULL::${table}, $2::jsonb)`, [target, JSON.stringify(rows.rows[0]!.rows)]);
			copied += result.rowCount ?? 0;
		}
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
	return copied;
}
