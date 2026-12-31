import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { OrderForm } from "./OrderForm";
import { OrdersTable } from "./OrdersTable";
import { SalesChart } from "./SalesChart";
import { isFormResult, isOrdersResult, isSummaryResult } from "./types";
import "./styles.css";

// The one widget bundle. The server serves this same HTML under three ui:// addresses, one per tool, and the widget chooses
// its screen from the SHAPE of the tool's result, so it needs no field that only one host sends. It uses only the
// standard ext-apps APIs, so it runs the same in Claude and ChatGPT.
type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

function Widgets() {
	const [result, setResult] = useState<ToolResult | null>(null);
	const [input, setInput] = useState<Record<string, unknown>>({});
	const { app, isConnected, error } = useApp({
		appInfo: { name: "stockroom-widgets", version: "1.0.0" },
		capabilities: {},
		onAppCreated: (created) => {
			// Set before the connection, so a result sent right away is not missed.
			created.ontoolinput = (params) => setInput(params.arguments ?? {});
			created.ontoolresult = (params) => setResult(params);
		},
	});
	// Adopts the host's theme, colors and fonts, and follows the user's light or dark switch.
	useHostStyles(app, app?.getHostContext());

	if (error) return <p role="alert" className="error">Could not start the widget: {error.message}</p>;
	if (!app || !isConnected) return <p className="muted">Connecting…</p>;
	if (!result) return <p className="muted">Waiting for the result…</p>;

	if (result.isError) {
		const block = result.content?.find((item) => item.type === "text");
		return <p role="alert" className="error">{block && "text" in block ? block.text : "The tool reported an error."}</p>;
	}
	const data = result.structuredContent;
	// Each result gets a fresh screen: the key changes when the host sends a new result into the same widget.
	if (isOrdersResult(data)) return <OrdersTable key={JSON.stringify(data).length + (data.nextCursor ?? "")} app={app} first={data} filters={input} />;
	if (isSummaryResult(data)) return <SalesChart summary={data} />;
	if (isFormResult(data)) return <OrderForm app={app} data={data} />;
	return <p className="muted">This result has no screen. The answer is in the chat.</p>;
}

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<Widgets />
	</StrictMode>,
);
