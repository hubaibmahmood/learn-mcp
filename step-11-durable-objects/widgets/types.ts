// The shapes the three tools return in structuredContent (see src/order-tools.ts and src/order-form.ts).
// The server is the source of truth: a widget never trusts them blindly, it checks them with the guards below.
export type Order = { orderId: number; orderNo: string; orderedOn: string; customer: string; city: string; items: number; lines: { product: string; quantity: number }[]; total: number };
export type OrdersResult = { orders: Order[]; nextCursor?: string };

export type SummaryTotal = { orders: number; units: number; revenue: number };
export type SummaryGroup = Record<string, string | number>;
export type SummaryResult = { groupBy: string; groups: SummaryGroup[]; moreGroups: boolean; total: SummaryTotal };

export type FormCustomer = { name: string; email: string };
export type FormProduct = { name: string; price: number };
export type FormResult = { customers: FormCustomer[]; products: FormProduct[]; moreCustomers: boolean; moreProducts: boolean };

export type CreatedOrder = {
	orderNo: string;
	orderedOn: string;
	customer: FormCustomer;
	items: { product: string; quantity: number; unitPrice: number; lineTotal: number }[];
	total: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const isOrdersResult = (value: unknown): value is OrdersResult => isRecord(value) && Array.isArray(value.orders);
export const isSummaryResult = (value: unknown): value is SummaryResult => isRecord(value) && Array.isArray(value.groups) && isRecord(value.total);
export const isFormResult = (value: unknown): value is FormResult => isRecord(value) && Array.isArray(value.customers) && Array.isArray(value.products);
export const isCreatedOrder = (value: unknown): value is CreatedOrder => isRecord(value) && typeof value.orderNo === "string" && Array.isArray(value.items);
