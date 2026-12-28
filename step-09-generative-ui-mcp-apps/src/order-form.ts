import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./for-tenant";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "./queries";
import { describeFailure } from "./sales-tools";
import { getTenant } from "./tenant";
import { WIDGET_URIS } from "./widget-uris";

// Opens the order form. It only READS: it hands the form the company's customers and products to choose from. The order
// itself is made by create_order, which the form calls through the host when the user presses "Place order".
const MAX_CHOICES = 100;

export function registerOrderFormTool(server: McpServer): void {
	registerAppTool(
		server,
		"open_order_form",
		{
			title: "Open the order form",
			description:
				`Open an interactive ORDER FORM in the chat, filled with the signed-in company's customers and products (up to ${MAX_CHOICES} of each), where the user chooses the customer and products, sets quantities, reviews and confirms. ` +
				`Choose it when the user wants to create, enter, place, add or record a new order (or says "new order", "order form") and has not given the exact customer, products and quantities, or when they ask to fill in a form. ` +
				`It only reads: the form itself creates the order when the user presses Place order, so never also call create_order for that order. ` +
				`Do not use it to look at existing orders (use list_orders, which shows a table) or to compare sales (use get_sales_summary, which shows a chart). ` +
				`When the user has already given the exact customer, products and quantities, call create_order directly instead. After calling it, say in one sentence that the form is open and wait for the user.`,
			inputSchema: z.object({}),
			outputSchema: z.object({
				customers: z.array(z.object({ name: z.string(), email: z.string() })),
				products: z.array(z.object({ name: z.string(), price: z.number() })),
				moreCustomers: z.boolean(),
				moreProducts: z.boolean(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
		},
		async (_args, ctx) => {
			const tenant = getTenant(ctx);
			try {
				const { customers, products } = await forTenant(ctx, async (client) => ({
					customers: await client.query<{ name: string; email: string }>(FORM_CUSTOMERS_SQL, [tenant.orgId, MAX_CHOICES + 1]),
					products: await client.query<{ name: string; price: number }>(FORM_PRODUCTS_SQL, [tenant.orgId, MAX_CHOICES + 1]),
				}));
				const moreCustomers = customers.rows.length > MAX_CHOICES;
				const moreProducts = products.rows.length > MAX_CHOICES;
				const data = { customers: customers.rows.slice(0, MAX_CHOICES), products: products.rows.slice(0, MAX_CHOICES), moreCustomers, moreProducts };
				// The text is for a chat that cannot show the form: it names what exists so the model can still call create_order.
				const text =
					`The order form is open with ${data.customers.length} customer(s) and ${data.products.length} product(s)${moreCustomers || moreProducts ? " (the lists are cut short; more exist)" : ""}. ` +
					`The user fills it in and confirms; the form creates the order. If you cannot see a form, customers: ${data.customers.map((c) => `${c.name} <${c.email}>`).join("; ") || "none"}. ` +
					`Products: ${data.products.map((p) => `${p.name} (${p.price})`).join("; ") || "none"}.`;
				return { content: [{ type: "text" as const, text }], structuredContent: data };
			} catch (error) {
				console.error("order form failed:", describeFailure(error));
				return { isError: true as const, content: [{ type: "text" as const, text: "The sales database could not answer right now. This is usually temporary: tell the user and try again in a moment." }] };
			}
		},
	);
}
