import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { openCursor, sealCursor } from "./cursor";
import { getTenant, type ToolContext } from "./tenant";
import { forTenant } from "./for-tenant";
import { describeFailure } from "./sales-tools";
import { WIDGET_URIS } from "./widget-uris";
import { LIST_ORDERS_SQL, SUMMARY_BY, SUMMARY_SQL, SUMMARY_TOTAL_SQL } from "./queries";

// Three tools over the orders. The first two are READ-ONLY and keep their answers small. A model reads every byte a tool returns, so a list tool
// returns one PAGE with a cursor for the next one, and a summary tool returns totals, never raw rows.
// Neither takes SQL, a company or a user: the company is the caller's, from the verified sign-in.

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const day = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "use the form YYYY-MM-DD")
	.refine((value) => {
		const parsed = new Date(`${value}T00:00:00Z`);
		return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
	}, "not a real calendar date");

const dateRange = {
	from: day.optional().describe("First day to include, YYYY-MM-DD. Leave out for no lower limit."),
	to: day.optional().describe("Last day to include, YYYY-MM-DD. Leave out for no upper limit."),
};
const fromBeforeTo = (value: { from?: string | undefined; to?: string | undefined }) => !value.from || !value.to || value.from <= value.to;
const rangeMessage = { message: "'from' must not be after 'to'" };

export const MAX_FILTER_LENGTH = 100;
const filterText = (what: string) =>
	z.string().trim().min(1).max(MAX_FILTER_LENGTH).optional().describe(what);

// ILIKE treats % and _ as wildcards. The model's text is a name, so those characters must match themselves.
const literal = (text: string | undefined) => (text === undefined ? null : text.replace(/[\\%_]/g, "\\$&"));

export function databaseError(error: unknown) {
	console.error("order tool failed:", describeFailure(error));
	return {
		isError: true as const,
		content: [{ type: "text" as const, text: "The sales database could not answer right now. This is usually temporary: tell the user and try again in a moment." }],
	};
}
export const userError = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

// A cursor says where the last page ended: that order's date and id. It is opaque to the model (it only passes it back)
// and it is SEALED (src/cursor.ts): it records the company, the person and the tool it was made for, so it is refused for
// anyone else, and for a made-up or edited one, or one more than an hour old.
const cursorSchema = z.object({ d: day, i: z.number().int().positive() });
const sealPosition = (owner: { orgId: string; userId: string }, last: { ordered_on: string; order_id: number }) =>
	sealCursor(env.BETTER_AUTH_SECRET, owner, "list_orders", { d: last.ordered_on, i: last.order_id });
async function decodeCursor(owner: { orgId: string; userId: string }, cursor: string): Promise<{ d: string; i: number } | null> {
	const parsed = cursorSchema.safeParse(await openCursor(env.BETTER_AUTH_SECRET, owner, "list_orders", cursor));
	return parsed.success ? parsed.data : null;
}

const MAX_PAGE = 25;
export const MAX_ITEMS = 20;
export const MAX_QUANTITY = 10_000;

// A problem the person can fix (an unknown customer or product). Thrown inside the transaction so nothing is saved,
// then turned into a plain message for the model.
export class Rejected extends Error {}

/**
 * Saves one order in the caller's company, or throws Rejected (nothing saved) when a customer or product is not found.
 * create_order and submit_draft both record orders through here. `beforeCommit` runs after the last statement, just before
 * COMMIT: an error thrown before it means nothing was saved, and one thrown after it leaves that unknown.
 */
export function createOrder(
	ctx: ToolContext,
	{ customer, items, orderedOn }: { customer: string; items: { product: string; quantity: number }[]; orderedOn: string },
	beforeCommit: () => void = () => {},
) {
	const tenant = getTenant(ctx);
	return forTenant(ctx, async (client) => {
		// One order at a time per company, so two orders created together get different numbers.
		// The lock is released by COMMIT or ROLLBACK.
		await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`sales.orders:${tenant.orgId}`]);

		const found = await client.query<{ customer_id: number; name: string; email: string }>(
			"SELECT customer_id, name, email FROM sales.customers WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2)) ORDER BY customer_id LIMIT 2",
			[tenant.orgId, customer],
		);
		if (found.rows.length === 0) {
			throw new Rejected(`No customer matches "${customer}". Use the customer's exact email or full name; customers can be seen with list_orders or answer_business_question (best_customers).`);
		}
		if (found.rows.length > 1) {
			throw new Rejected(`More than one customer is called "${customer}". Use the customer's exact email address instead.`);
		}
		const who = found.rows[0]!;

		const names = items.map((i) => i.product.toLowerCase());
		const products = await client.query<{ product_id: number; name: string }>("SELECT product_id, name FROM sales.products WHERE org_id = $1 AND lower(name) = ANY($2::text[])", [tenant.orgId, names]);
		const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
		const unknown = items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => `"${i.product}"`);
		if (unknown.length) {
			const known = await client.query<{ name: string }>("SELECT name FROM sales.products WHERE org_id = $1 ORDER BY name LIMIT 30", [tenant.orgId]);
			throw new Rejected(
				`No product matches ${unknown.join(", ")}. Nothing was created. Product names that exist: ${known.rows.map((p) => p.name).join(", ") || "none yet"}. Use these exact names.`,
			);
		}

		const next = await client.query<{ order_id: number }>("SELECT coalesce(max(order_id), 0) + 1 AS order_id FROM sales.orders WHERE org_id = $1", [tenant.orgId]);
		const orderId = next.rows[0]!.order_id;
		const orderNo = `SO-${String(orderId).padStart(4, "0")}`;
		await client.query("INSERT INTO sales.orders (org_id, order_id, order_no, customer_id, ordered_on) VALUES ($1, $2, $3, $4, $5::date)", [tenant.orgId, orderId, orderNo, who.customer_id, orderedOn]);
		// The price is copied from the product row by the database in this same statement: what the order costs is what the list said at this moment.
		const lines = await client.query<{ product_id: number; quantity: number; unit_price: number }>(
			`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
			 SELECT $1::text, $2::int, p.product_id, t.quantity, p.list_price
			 FROM unnest($3::int[], $4::int[]) AS t(product_id, quantity)
			 JOIN sales.products p ON p.org_id = $1::text AND p.product_id = t.product_id
			 RETURNING product_id, quantity, unit_price::float8 AS unit_price`,
			[tenant.orgId, orderId, items.map((i) => byName.get(i.product.toLowerCase())!.product_id), items.map((i) => i.quantity)],
		);
		const nameById = new Map(products.rows.map((p) => [p.product_id, p.name]));
		const lineItems = lines.rows
			.map((l) => ({ product: nameById.get(l.product_id)!, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: Math.round(l.quantity * l.unit_price * 100) / 100 }))
			.sort((a, b) => a.product.localeCompare(b.product));
		const total = Math.round(lineItems.reduce((sum, l) => sum + l.lineTotal, 0) * 100) / 100;
		beforeCommit();
		return { orderId, orderNo, orderedOn, customer: { name: who.name, email: who.email }, items: lineItems, total };
	}, { write: true });
}

export function registerOrderTools(server: McpServer): void {
	registerAppTool(
		server,
		"list_orders",
		{
			title: "List orders",
			description:
				`List the signed-in company's orders, newest first, one page at a time. Each row is one order: its number, date, customer, city, the products on it with their quantities, how many different products that is, and its total. You don't need one call per product to learn what an order holds. ` +
				`Use it to find or browse specific orders. Filters are optional and combine: a date range, part of a customer's name (or their exact email) and part of a product's name. ` +
				`Each total is in the company's currency (get_company_settings names it). A page holds at most ${MAX_PAGE} orders. When more orders match, the answer includes nextCursor: call the tool again with the SAME filters and that cursor to get the next page. ` +
				`It shows the ORDERS TABLE screen. Do not use it to add up money or count orders over time (use get_sales_summary), to enter a new order (use open_order_form), and do not fetch every page when a summary answers the question.`,
			inputSchema: z
				.object({
					...dateRange,
					customer: filterText("Part of the customer's name (not case sensitive), or their exact email address."),
					product: filterText("Part of a product name (not case sensitive). Matches orders that contain that product."),
					limit: z.number().int().min(1, "limit must be at least 1").max(MAX_PAGE, `limit is at most ${MAX_PAGE}`).default(10).describe(`Orders per page (1 to ${MAX_PAGE}). Defaults to 10.`),
					cursor: z.string().max(512).optional().describe("nextCursor from the previous page, with the same filters. Leave out for the first page."),
				})
				.refine(fromBeforeTo, rangeMessage),
			outputSchema: z.object({
				orders: z.array(
					z.object({
						orderId: z.number(),
						orderNo: z.string(),
						orderedOn: z.string(),
						customer: z.string(),
						city: z.string(),
						items: z.number(),
						lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
						total: z.number(),
					}),
				),
				nextCursor: z.string().optional(),
			}),
			annotations,
			_meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
		},
		async ({ from, to, customer, product, limit, cursor }, ctx) => {
			const tenant = getTenant(ctx);
			const after = cursor === undefined ? null : await decodeCursor(tenant, cursor);
			if (cursor !== undefined && !after) {
				return userError("That cursor is not valid, or it has expired. Use the nextCursor from the previous page exactly as given, or leave cursor out to start from the first page.");
			}
			try {
				const result = await forTenant(ctx, (client) =>
					client.query<{ order_id: number; order_no: string; ordered_on: string; customer: string; city: string; items: number; total: number; lines: { product: string; quantity: number }[] }>(LIST_ORDERS_SQL, [
						tenant.orgId,
						from ?? null,
						to ?? null,
						literal(customer),
						literal(product),
						after?.d ?? null,
						after?.i ?? null,
						limit + 1,
					]),
				);
				const hasMore = result.rows.length > limit;
				const page = result.rows.slice(0, limit);
				const orders = page.map((r) => ({ orderId: r.order_id, orderNo: r.order_no, orderedOn: r.ordered_on, customer: r.customer, city: r.city, items: r.items, lines: r.lines, total: r.total }));
				const nextCursor = hasMore ? await sealPosition(tenant, page[page.length - 1]!) : undefined;
				const text = orders.length
					? `${orders.length} order(s), newest first${nextCursor ? `. More orders match: pass nextCursor "${nextCursor}" with the same filters for the next page` : ". That is the last page"}.\n${JSON.stringify(orders)}`
					: cursor ? "No more orders match these filters." : "No orders match these filters.";
				return { content: [{ type: "text" as const, text }], structuredContent: { orders, ...(nextCursor ? { nextCursor } : {}) } };
			} catch (error) {
				return databaseError(error);
			}
		},
	);

	registerAppTool(
		server,
		"get_sales_summary",
		{
			title: "Summarize sales",
			description:
				`Total the signed-in company's sales, grouped by month, by product or by customer, optionally inside a date range. Each group has its number of orders, units sold and revenue, and the answer also gives the overall total for the same range. ` +
				`Use it for "how much", "which products or customers are biggest" and "how are we trending" questions. By month it returns the most recent months first; by product or customer it returns the biggest first. ` +
				`It returns at most the number of groups you ask for and says when there are more, and it shows the SALES CHART screen. Revenue is in the company's currency (get_company_settings names it), computed as quantity times the price paid. For a monthly review, the monthly-sales-review skill gives the full procedure when the client has loaded it. To look at individual orders use list_orders instead, and to enter a new order use open_order_form.`,
			inputSchema: z
				.object({
					group_by: z.enum(SUMMARY_BY).describe("How to group: 'month', 'product' or 'customer'."),
					...dateRange,
					limit: z.number().int().min(1, "limit must be at least 1").max(50, "limit is at most 50").default(12).describe("Maximum number of groups to return (1 to 50). Defaults to 12."),
				})
				.refine(fromBeforeTo, rangeMessage),
			outputSchema: z.object({
				groupBy: z.string(),
				groups: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
				moreGroups: z.boolean(),
				total: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
			}),
			annotations,
			_meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
		},
		async ({ group_by, from, to, limit }, ctx) => {
			const tenant = getTenant(ctx);
			try {
				const { rows, total } = await forTenant(ctx, async (client) => {
					const params = [tenant.orgId, from ?? null, to ?? null];
					const groups = await client.query<Record<string, string | number>>(SUMMARY_SQL[group_by], [...params, limit + 1]);
					const totals = await client.query<{ orders: number; units: number | null; revenue: number | null }>(SUMMARY_TOTAL_SQL, params);
					return { rows: groups.rows, total: totals.rows[0] };
				});
				const moreGroups = rows.length > limit;
				const groups = rows.slice(0, limit);
				const totals = { orders: total?.orders ?? 0, units: total?.units ?? 0, revenue: total?.revenue ?? 0 };
				const text = groups.length
					? `Sales by ${group_by}${from || to ? ` (${from ?? "the start"} to ${to ?? "today"})` : ""}: ${totals.orders} order(s), ${totals.units} unit(s), revenue ${totals.revenue} in total.` +
						`${moreGroups ? ` Showing the first ${limit} groups; more exist.` : ""}\n${JSON.stringify(groups)}`
					: "No sales in that range.";
				return { content: [{ type: "text" as const, text }], structuredContent: { groupBy: group_by, groups, moreGroups, total: totals } };
			} catch (error) {
				return databaseError(error);
			}
		},
	);
	server.registerTool(
		"create_order",
		{
			title: "Create an order",
			description:
				`Record one new order for a customer of the signed-in company: the customer, one to ${MAX_ITEMS} products with a quantity each, and optionally the order date (today if left out). ` +
				`Use it only when the user clearly asks to record or place an order, and read the details back to them first; it ADDS a real order and there is no tool to undo it. ` +
				`Identify the customer by exact email or exact full name, and each product by its exact name (not case sensitive). Prices are never given: each line is priced at the product's current list price and that price is kept on the order. ` +
				`If a customer or product is not found, the error lists names that exist, so correct the details and call again. Do not call it twice for the same order: a repeat creates a second order. If the user has not given every detail, use open_order_form instead so they can choose on screen. To build an order up over several messages, use add_to_draft and then submit_draft.`,
			inputSchema: z
				.strictObject({
					customer: z.string().trim().min(1, "customer is required").max(MAX_FILTER_LENGTH).describe("The customer's exact email address, or their exact full name."),
					items: z
						.array(
							z.strictObject({
								product: z.string().trim().min(1, "product is required").max(MAX_FILTER_LENGTH).describe("The product's exact name."),
								quantity: z.number().int("quantity must be a whole number").min(1, "quantity must be at least 1").max(MAX_QUANTITY, `quantity is at most ${MAX_QUANTITY}`).describe("How many units, a whole number from 1 up."),
							}),
						)
						.min(1, "an order needs at least one item")
						.max(MAX_ITEMS, `an order has at most ${MAX_ITEMS} items`)
						.describe(`The products ordered, one entry per product (${MAX_ITEMS} at most).`),
					ordered_on: day.optional().describe("The order date, YYYY-MM-DD, today or earlier. Leave out for today."),
				})
				.refine((value) => new Set(value.items.map((i) => i.product.toLowerCase())).size === value.items.length, {
					message: "each product may appear only once: add its quantities together in a single item",
					path: ["items"],
				}),
			outputSchema: z.object({
				orderId: z.number(),
				orderNo: z.string(),
				orderedOn: z.string(),
				customer: z.object({ name: z.string(), email: z.string() }),
				items: z.array(z.object({ product: z.string(), quantity: z.number(), unitPrice: z.number(), lineTotal: z.number() })),
				total: z.number(),
			}),
			// Not read-only. Not destructive: it only adds a row and never changes or deletes one. Not idempotent: repeating it adds another order.
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async ({ customer, items, ordered_on }, ctx) => {
			const tenant = getTenant(ctx);
			const today = new Date().toISOString().slice(0, 10);
			if (ordered_on !== undefined && ordered_on > today) {
				return userError(`ordered_on is ${ordered_on}, which is in the future (today is ${today}). Use today's date or an earlier one, or leave ordered_on out.`);
			}
			const orderedOn = ordered_on ?? today;
			try {
				const order = await createOrder(ctx, { customer, items, orderedOn });
				const text = `Created order ${order.orderNo} for ${order.customer.name} dated ${order.orderedOn}: ${order.items.map((i) => `${i.quantity} x ${i.product} at ${i.unitPrice}`).join(", ")}. Total ${order.total}.`;
				return { content: [{ type: "text" as const, text }], structuredContent: order };
			} catch (error) {
				if (error instanceof Rejected) return userError(error.message);
				return databaseError(error);
			}
		},
	);
}
