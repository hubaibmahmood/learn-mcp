// The ui:// addresses of the three widgets. One address per tool, and all three serve the same bundle (src/widgets.ts):
// the widget picks its screen from the shape of the tool's result.
export const WIDGET_URIS = {
	ordersTable: "ui://stockroom/orders-table.html",
	salesChart: "ui://stockroom/sales-chart.html",
	orderForm: "ui://stockroom/order-form.html",
} as const;
