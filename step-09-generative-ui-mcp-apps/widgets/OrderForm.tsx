import { useMemo, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { money } from "./format";
import { isCreatedOrder, type CreatedOrder, type FormResult } from "./types";

const MAX_LINES = 20;
type Line = { product: string; quantity: number };

// Fill in, check, then place. The form NEVER writes to the database: "Place order" asks the host to call create_order,
// which signs the call with the user's own token and re-checks their company, exactly as if the model had called it.
export function OrderForm({ app, data }: { app: App; data: FormResult }) {
	const [customer, setCustomer] = useState("");
	const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
	const [stage, setStage] = useState<"edit" | "review" | "sending" | "done">("edit");
	const [problem, setProblem] = useState<string | null>(null);
	const [created, setCreated] = useState<CreatedOrder | null>(null);

	const price = useMemo(() => new Map(data.products.map((product) => [product.name, product.price])), [data.products]);
	const filled = lines.filter((line) => line.product !== "");
	const duplicate = new Set(filled.map((line) => line.product)).size !== filled.length;
	const estimate = filled.reduce((sum, line) => sum + (price.get(line.product) ?? 0) * line.quantity, 0);
	const ready = customer !== "" && filled.length > 0 && !duplicate;
	const chosen = data.customers.find((c) => c.email === customer);

	const setLine = (index: number, change: Partial<Line>) => setLines((current) => current.map((line, i) => (i === index ? { ...line, ...change } : line)));

	async function place() {
		// The button is disabled while sending, and the stage leaves "review" at once, so one click can only make one order.
		if (stage !== "review") return;
		setStage("sending");
		setProblem(null);
		try {
			const result = await app.callServerTool({ name: "create_order", arguments: { customer, items: filled.map((line) => ({ product: line.product, quantity: line.quantity })) } });
			if (result.isError || !isCreatedOrder(result.structuredContent)) {
				const block = result.content.find((item) => item.type === "text");
				setProblem(block && "text" in block ? block.text : "The order could not be created.");
				setStage("edit");
				return;
			}
			const order = result.structuredContent;
			setCreated(order);
			setStage("done");
			// Tells the model what happened without adding a message to the chat.
			app.updateModelContext({ content: [{ type: "text", text: `The user placed order ${order.orderNo} for ${order.customer.name}, total ${order.total}, from the order form.` }] }).catch(() => undefined);
		} catch (error) {
			// An unknown outcome: do not offer a second click that could make a duplicate order.
			setProblem(`${error instanceof Error ? error.message : "The call failed"}. Check the orders list before trying again, in case the order was created.`);
			setStage("edit");
		}
	}

	if (stage === "done" && created) {
		return (
			<section>
				<h2>Order {created.orderNo} created</h2>
				<p>
					{created.customer.name}, {created.orderedOn}
				</p>
				<ul>
					{created.items.map((item) => (
						<li key={item.product}>
							{item.quantity} × {item.product} at {money(item.unitPrice)} = {money(item.lineTotal)}
						</li>
					))}
				</ul>
				<p>
					<strong>Total {money(created.total)}</strong>
				</p>
			</section>
		);
	}

	const locked = stage !== "edit";
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (stage === "edit" && ready) setStage("review");
			}}
		>
			<h2>New order</h2>
			<label>
				Customer
				<select value={customer} onChange={(event) => setCustomer(event.target.value)} disabled={locked} required>
					<option value="">Choose a customer</option>
					{data.customers.map((c) => (
						<option key={c.email} value={c.email}>
							{c.name} ({c.email})
						</option>
					))}
				</select>
			</label>
			{lines.map((line, index) => (
				<div className="line" key={index}>
					<label>
						Product
						<select value={line.product} onChange={(event) => setLine(index, { product: event.target.value })} disabled={locked}>
							<option value="">Choose a product</option>
							{data.products.map((p) => (
								<option key={p.name} value={p.name}>
									{p.name} ({money(p.price)})
								</option>
							))}
						</select>
					</label>
					<label>
						Quantity
						<input type="number" min={1} max={10000} step={1} value={line.quantity} disabled={locked} onChange={(event) => setLine(index, { quantity: Math.max(1, Math.floor(Number(event.target.value)) || 1) })} />
					</label>
					<button type="button" onClick={() => setLines((current) => current.filter((_, i) => i !== index))} disabled={locked || lines.length === 1} aria-label={`Remove line ${index + 1}`}>
						Remove
					</button>
				</div>
			))}
			{data.moreCustomers || data.moreProducts ? <p className="muted">The lists show the first names only; ask for a specific customer or product to order something else.</p> : null}
			<p>
				<button type="button" onClick={() => setLines((current) => [...current, { product: "", quantity: 1 }])} disabled={locked || lines.length >= MAX_LINES}>
					Add a product
				</button>
			</p>
			{duplicate ? <p role="alert" className="error">Each product can appear only once: add the quantities together.</p> : null}
			<p className="muted">Estimated total at today's list prices: {money(estimate)}. The order keeps the price at the moment it is created.</p>
			{problem ? <p role="alert" className="error">{problem}</p> : null}
			{stage === "edit" ? (
				<button type="submit" disabled={!ready}>
					Review order
				</button>
			) : (
				<div role="group" aria-label="Confirm the order">
					<p>
						Place an order for <strong>{chosen?.name}</strong> with {filled.length} product{filled.length === 1 ? "" : "s"}, about {money(estimate)}? This adds a real order.
					</p>
					<button type="button" onClick={place} disabled={stage === "sending"}>
						{stage === "sending" ? "Placing…" : "Place order"}
					</button>{" "}
					<button type="button" onClick={() => setStage("edit")} disabled={stage === "sending"}>
						Back
					</button>
				</div>
			)}
		</form>
	);
}
