import { useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { money } from "./format";
import { isOrdersResult, type Order, type OrdersResult } from "./types";

type Props = { app: App; first: OrdersResult; filters: Record<string, unknown> };

// The tool's own page is shown at once. "Show more" asks the SAME tool for the next page through the host, with the same
// filters and the sealed cursor the server gave. The widget names no company: the host sends the signed-in user's token.
export function OrdersTable({ app, first, filters }: Props) {
	const [orders, setOrders] = useState<Order[]>(first.orders);
	const [nextCursor, setNextCursor] = useState<string | undefined>(first.nextCursor);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);

	async function showMore() {
		if (!nextCursor || busy) return;
		setBusy(true);
		setProblem(null);
		try {
			const result = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: nextCursor } });
			const page = result.structuredContent;
			if (result.isError || !isOrdersResult(page)) {
				const block = result.content.find((item) => item.type === "text");
				setProblem(block && "text" in block ? block.text : "The next page could not be loaded.");
				return;
			}
			setOrders((current) => [...current, ...page.orders]);
			setNextCursor(page.nextCursor);
		} catch (error) {
			setProblem(error instanceof Error ? error.message : "The next page could not be loaded.");
		} finally {
			setBusy(false);
		}
	}

	if (orders.length === 0) return <p className="muted">No orders match these filters.</p>;
	return (
		<section>
			<div className="scroll">
				<table>
					<caption className="sr-only">Orders, newest first</caption>
					<thead>
						<tr>
							<th scope="col">Order</th>
							<th scope="col">Date</th>
							<th scope="col">Customer</th>
							<th scope="col">City</th>
							<th scope="col">Products</th>
							<th scope="col" className="num">Total</th>
						</tr>
					</thead>
					<tbody>
						{orders.map((order) => (
							<tr key={order.orderId}>
								<th scope="row">{order.orderNo}</th>
								<td>{order.orderedOn}</td>
								<td>{order.customer}</td>
								<td>{order.city}</td>
								<td>
									{order.lines.map((line) => (
										<div key={line.product}>
											{line.quantity} × {line.product}
										</div>
									))}
								</td>
								<td className="num">{money(order.total)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<p className="muted" aria-live="polite">
				{orders.length} order{orders.length === 1 ? "" : "s"} shown{nextCursor ? ", more available" : ", that is all of them"}.
			</p>
			{problem ? <p role="alert" className="error">{problem}</p> : null}
			{nextCursor ? (
				<button type="button" onClick={showMore} disabled={busy}>
					{busy ? "Loading…" : "Show more"}
				</button>
			) : null}
		</section>
	);
}
