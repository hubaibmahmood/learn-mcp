import { describe, expect, it } from "vitest";
import { callToolAs, rpcAs, type Caller } from "./helpers";

// The widgets as a host sees them: the ui:// resources the server lists and serves, and the tools that point at them.
const demo: Caller = { userId: "user_demo", orgId: "org_demo", role: "member" };
const empty: Caller = { userId: "user_widgets_empty", orgId: "org_widgets_empty", role: "member" };

const URIS = ["ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/order-form.html"];
const TOOL_TO_URI: Record<string, string> = { list_orders: URIS[0]!, get_sales_summary: URIS[1]!, open_order_form: URIS[2]! };

describe("the ui:// resources", () => {
	it("lists the three widgets", async () => {
		const { result } = await rpcAs(demo, "resources/list", {});
		const uris = (result.resources as { uri: string }[]).map((r) => r.uri);
		for (const uri of URIS) expect(uris).toContain(uri);
	});

	it("serves each one as the MCP Apps HTML type, with no outside address allowed", async () => {
		for (const uri of URIS) {
			const { result } = await rpcAs(demo, "resources/read", { uri });
			const [content] = result.contents as { uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: Record<string, unknown> } } }[];
			expect(content!.uri).toBe(uri);
			expect(content!.mimeType).toBe("text/html;profile=mcp-app");
			expect(content!.text).toMatch(/^<!doctype html>/i);
			// An empty csp declares no connect, resource or frame domain: the sandbox blocks everything outside.
			expect(content!._meta?.ui?.csp).toEqual({});
		}
	});

	it("holds no company data: the same page for everyone", async () => {
		const [a, b] = await Promise.all([rpcAs(demo, "resources/read", { uri: URIS[0]! }), rpcAs(empty, "resources/read", { uri: URIS[0]! })]);
		expect(a.result.contents[0].text).toBe(b.result.contents[0].text);
	});
});

describe("the tools that open a widget", () => {
	it("each points at a ui:// resource the server really serves", async () => {
		const { result } = await rpcAs(demo, "tools/list", {});
		const tools = result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
		for (const [name, uri] of Object.entries(TOOL_TO_URI)) {
			expect(tools.find((t) => t.name === name)?._meta?.ui?.resourceUri, name).toBe(uri);
		}
		// create_order has no widget of its own: the form calls it.
		expect(tools.find((t) => t.name === "create_order")?._meta?.ui).toBeUndefined();
	});

	it("open_order_form lists only the signed-in company's customers and products, and nothing is written", async () => {
		const mine = await callToolAs(demo, "open_order_form", {});
		expect(mine.isError).toBeUndefined();
		expect(mine.structuredContent.customers.length).toBeGreaterThan(0);
		expect(mine.structuredContent.products.length).toBeGreaterThan(0);
		expect(mine.structuredContent.customers[0]).toEqual({ name: expect.any(String), email: expect.any(String) });
		expect(mine.structuredContent.products[0]).toEqual({ name: expect.any(String), price: expect.any(Number) });

		// A company with no rows of its own sees no one else's.
		const none = await callToolAs(empty, "open_order_form", { orgId: "org_demo", org_id: "org_demo" });
		expect(none.structuredContent.customers).toEqual([]);
		expect(none.structuredContent.products).toEqual([]);
	});
});

// The model picks a screen from these descriptions alone, so each one must say WHEN to choose it and which tool to use instead.
describe("the descriptions that steer the model", () => {
	it("each widget tool says what it shows, when to choose it, and points the other requests at the right tool", async () => {
		const { result } = await rpcAs(demo, "tools/list", {});
		const text = (name: string) => (result.tools as { name: string; description: string }[]).find((t) => t.name === name)!.description;
		expect(text("list_orders")).toMatch(/ORDERS TABLE/);
		expect(text("list_orders")).toMatch(/get_sales_summary/);
		expect(text("list_orders")).toMatch(/open_order_form/);
		expect(text("get_sales_summary")).toMatch(/SALES CHART/);
		expect(text("get_sales_summary")).toMatch(/list_orders/);
		expect(text("get_sales_summary")).toMatch(/open_order_form/);
		expect(text("open_order_form")).toMatch(/ORDER FORM/);
		expect(text("open_order_form")).toMatch(/list_orders/);
		expect(text("open_order_form")).toMatch(/get_sales_summary/);
		expect(text("open_order_form")).toMatch(/never also call create_order/);
		expect(text("create_order")).toMatch(/open_order_form/);
	});

	it("the widget resources say which tool shows them and when", async () => {
		const { result } = await rpcAs(demo, "resources/list", {});
		const list = result.resources as { uri: string; description?: string }[];
		for (const [tool, uri] of Object.entries(TOOL_TO_URI)) expect(list.find((r) => r.uri === uri)?.description, uri).toContain(tool);
	});
});

