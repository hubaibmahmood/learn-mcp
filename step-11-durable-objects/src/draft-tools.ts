import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createOrder, databaseError, MAX_FILTER_LENGTH, MAX_ITEMS, MAX_QUANTITY, Rejected, userError } from "./order-tools";
import { getTenant, type ToolContext } from "./tenant";
import { userStateFor, type DraftView } from "./user-state";

// Four tools over the draft order, which lives in the signed-in user's own Durable Object (src/user-state.ts). No tool
// takes a user or company: the object is chosen from the verified sign-in.

// The object for the person making this call.
const myState = (ctx: ToolContext) => userStateFor(getTenant(ctx));

const draftSchema = z.object({
	customer: z.string().nullable(),
	items: z.array(z.object({ product: z.string(), quantity: z.number() })),
	status: z.enum(["open", "submitting", "unknown"]),
});

function describeDraft(draft: DraftView): string {
	if (!draft.items.length && !draft.customer) return "The draft is empty.";
	const lines = draft.items.map((i) => `${i.quantity} x ${i.product}`).join(", ") || "no products yet";
	const state = draft.status === "submitting" ? " It is being submitted." : draft.status === "unknown" ? " An earlier submit did not confirm: check list_orders, then clear_draft." : "";
	return `Draft for ${draft.customer ?? "(no customer yet)"}: ${lines}.${state}`;
}

const answer = (text: string, draft: DraftView) => ({ content: [{ type: "text" as const, text }], structuredContent: draft });

const stateError = (error: unknown) => {
	console.error("draft tool failed:", error instanceof Error ? error.name : "unknown error");
	return userError("The draft could not be reached just now. Try again in a moment.");
};

export function registerDraftTools(server: McpServer): void {
	server.registerTool(
		"add_to_draft",
		{
			title: "Add to the draft order",
			description:
				`Add products to the signed-in user's draft order, or set its customer. The draft is kept between messages and chats until it is submitted or cleared, or left unchanged for 24 hours. Nothing is ordered until submit_draft. ` +
				`Quantities are ADDED: a product already in the draft has the new quantity added to its line, so do not repeat a call that succeeded. ` +
				`Use it when the user builds an order step by step. When they give a whole order at once and want it placed, use create_order.`,
			inputSchema: z
				.strictObject({
					customer: z.string().trim().min(1).max(MAX_FILTER_LENGTH).optional().describe("The customer's exact email address or full name. Needed once, before submitting."),
					items: z
						.array(
							z.strictObject({
								product: z.string().trim().min(1, "product is required").max(MAX_FILTER_LENGTH).describe("The product's exact name."),
								quantity: z.number().int("quantity must be a whole number").min(1, "quantity must be at least 1").max(MAX_QUANTITY, `quantity is at most ${MAX_QUANTITY}`).describe("How many units to add."),
							}),
						)
						.max(MAX_ITEMS, `at most ${MAX_ITEMS} items`)
						.default([])
						.describe("Products to add."),
				})
				.refine((v) => v.customer !== undefined || v.items.length > 0, { message: "give a customer, at least one item, or both" }),
			outputSchema: draftSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async ({ customer, items }, ctx) => {
			const state = myState(ctx);
			try {
				const result = await state.addToDraft(customer, items, { maxItems: MAX_ITEMS, maxQuantity: MAX_QUANTITY });
				if (!result.ok) return userError(result.message);
				const { draft, changes } = result.value;
				return answer(`${changes.length ? `Added. ${changes.join("; ")}. ` : "Customer set. "}${describeDraft(draft)}`, draft);
			} catch (error) {
				return stateError(error);
			}
		},
	);

	server.registerTool(
		"view_draft",
		{
			title: "View the draft order",
			description: "Show the signed-in user's draft order: its customer, products and quantities. It has no prices, and nothing in it is ordered yet. A draft left unchanged for 24 hours is cleared. For orders already placed use list_orders.",
			inputSchema: z.strictObject({}),
			outputSchema: draftSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const state = myState(ctx);
			try {
				const draft = await state.viewDraft();
				return answer(describeDraft(draft), draft);
			} catch (error) {
				return stateError(error);
			}
		},
	);

	server.registerTool(
		"clear_draft",
		{
			title: "Clear the draft order",
			description: "Throw away the signed-in user's whole draft order, customer and all lines. Use it only when the user asks to start over or drop the draft. It does not touch orders already placed.",
			inputSchema: z.strictObject({}),
			outputSchema: draftSchema,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async (_args, ctx) => {
			const state = myState(ctx);
			try {
				const result = await state.clearDraft();
				if (!result.ok) return userError(result.message);
				return answer(result.value.hadLines ? "The draft was cleared." : "The draft is now empty.", { customer: null, items: [], status: "open" });
			} catch (error) {
				return stateError(error);
			}
		},
	);

	server.registerTool(
		"submit_draft",
		{
			title: "Submit the draft order",
			description:
				"Place the signed-in user's draft as a real order, dated today and priced at current list prices, then empty the draft. Read the draft back to the user and get their yes first: there is no tool to undo an order. " +
				"If a customer or product is not found, nothing is ordered and the draft is kept: correct it with clear_draft and add_to_draft.",
			inputSchema: z.strictObject({}),
			outputSchema: z.object({ orderId: z.number(), orderNo: z.string(), customer: z.string(), total: z.number() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async (_args, ctx) => {
			const state = myState(ctx);
			let begun;
			try {
				begun = await state.beginSubmit();
			} catch (error) {
				return stateError(error);
			}
			if (!begun.ok) return userError(begun.message);
			const { id, customer, items } = begun.value;

			// If telling the object fails, the draft stays locked and turns "unknown" after a timeout. It is never sent twice.
			const finish = async (outcome: "saved" | "not_saved" | "unknown") => {
				try {
					await state.finishSubmit(id, outcome);
				} catch (error) {
					console.error("draft finish failed:", error instanceof Error ? error.name : "unknown error");
				}
			};

			let committing = false;
			try {
				const order = await createOrder(ctx, { customer, items, orderedOn: new Date().toISOString().slice(0, 10) }, () => {
					committing = true;
				});
				await finish("saved");
				const text = `Created order ${order.orderNo} for ${order.customer.name}: ${order.items.map((i) => `${i.quantity} x ${i.product} at ${i.unitPrice}`).join(", ")}. Total ${order.total}. The draft is now empty.`;
				return { content: [{ type: "text" as const, text }], structuredContent: { orderId: order.orderId, orderNo: order.orderNo, customer: order.customer.name, total: order.total } };
			} catch (error) {
				if (committing) {
					await finish("unknown");
					databaseError(error);
					return userError("The database did not confirm the save, so the order may or may not exist. Check list_orders before doing anything else. The draft is locked so it can't be sent twice.");
				}
				await finish("not_saved");
				if (error instanceof Rejected) return userError(`${error.message} The draft is kept.`);
				return databaseError(error);
			}
		},
	);
}
