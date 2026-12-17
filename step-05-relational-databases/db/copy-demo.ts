import type { Client } from "pg";

// Copies every table of the demo company, parents before children, in one transaction.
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
		["sales.products", ["product_id", "category_id", "name", "list_price"]],
		["sales.orders", ["order_id", "order_no", "customer_id", "ordered_on"]],
		["sales.order_items", ["order_id", "product_id", "quantity", "unit_price"]],
	];
	const existing = await client.query("SELECT 1 FROM sales.orders WHERE org_id = $1 LIMIT 1", [target]);
	if (existing.rowCount) throw new Error(`Company ${target} already has sales. Nothing copied.`);
	let copied = 0;
	await client.query("BEGIN");
	try {
		for (const [table, columns] of tables) {
			const list = columns.join(", ");
			const result = await client.query(`INSERT INTO ${table} (org_id, ${list}) SELECT $1, ${list} FROM ${table} WHERE org_id = $2`, [target, source]);
			copied += result.rowCount ?? 0;
		}
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
	return copied;
}
