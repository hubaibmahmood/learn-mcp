import { money, whole } from "./format";
import type { SummaryResult } from "./types";

// Bars drawn with plain HTML and CSS: no chart library, nothing to load, and the numbers stay real text a screen reader reads.
const LABEL_KEY: Record<string, string> = { month: "month", product: "product", customer: "customer" };

export function SalesChart({ summary }: { summary: SummaryResult }) {
	const key = LABEL_KEY[summary.groupBy] ?? summary.groupBy;
	// By month the tool returns the newest first; a chart reads left to right, oldest first.
	const groups = summary.groupBy === "month" ? [...summary.groups].reverse() : summary.groups;
	const rows = groups.map((group) => ({ label: String(group[key] ?? ""), revenue: Number(group.revenue ?? 0), orders: Number(group.orders ?? 0), units: Number(group.units ?? 0) }));
	const top = Math.max(1, ...rows.map((row) => row.revenue));
	if (rows.length === 0) return <p className="muted">No sales in that range.</p>;
	return (
		<section>
			<h2>Revenue by {summary.groupBy}</h2>
			<p className="muted">
				{whole(summary.total.orders)} orders, {whole(summary.total.units)} units, revenue {money(summary.total.revenue)} in total.
			</p>
			<ul className="bars">
				{rows.map((row) => (
					<li key={row.label}>
						<span className="bar-label">{row.label}</span>
						<span className="bar-track" aria-hidden="true">
							<span className="bar-fill" style={{ width: `${Math.max(2, (row.revenue / top) * 100)}%` }} />
						</span>
						<span className="bar-value">
							{money(row.revenue)}
							<span className="sr-only">, {row.orders} orders, {row.units} units</span>
						</span>
					</li>
				))}
			</ul>
			{summary.moreGroups ? <p className="muted">Only the first {rows.length} groups are shown; more exist.</p> : null}
		</section>
	);
}
