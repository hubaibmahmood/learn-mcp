import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (dev, test and deploy run it first): ONE html file with React, the ext-apps code and the
// styles inline.
import widgetHtml from "../widgets/dist/app.html?raw";
import { WIDGET_URIS } from "./widget-uris";

const widgets = [
	{ title: "Orders table", uri: WIDGET_URIS.ordersTable, description: "Orders table: one row per order (number, date, customer, city, items, total) with a Show more button. Shown by list_orders, when the user asks to see or look up orders." },
	{ title: "Sales chart", uri: WIDGET_URIS.salesChart, description: "Sales chart: bars of revenue by month, product or customer with the overall total. Shown by get_sales_summary, when the user asks for a chart, trend, ranking or comparison." },
	{ title: "Order form", uri: WIDGET_URIS.orderForm, description: "Order form: pick a customer and products, review, then place the order. Shown by open_order_form, when the user wants to enter or place a new order." },
] as const;

// The widget is a STATIC page. It holds no company data: the data arrives in the tool's result, which the server built for the
// signed-in company only. So these resources are the same for everyone, and reading them still needs a signed-in call to /mcp.
//
// The sandbox rules: `csp` is empty, which means the widget may not connect to, or load anything from, any outside address.
// That is why the bundle is self-contained. Nothing here is specific to one chat client.
export function registerWidgets(server: McpServer): void {
	for (const widget of widgets) {
		registerAppResource(server, widget.title, widget.uri, { description: widget.description, _meta: { ui: { csp: {}, prefersBorder: true } } }, async () => ({
			contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml, _meta: { ui: { csp: {}, prefersBorder: true } } }],
		}));
	}
}
