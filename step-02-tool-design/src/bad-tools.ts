import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// DELIBERATELY BADLY DESIGNED. This file exists only to compare against `create_note`
// in tools.ts (see tool-design-comparison.md). It is NOT registered in index.ts, so it is
// never deployed. Do not copy this style.

export function registerBadTools(server: McpServer, notes: KVNamespace): void {
	server.registerTool(
		// Vague name: "data" and "do" say nothing about notes or about saving.
		"do_data",
		{
			// No description, no title, no annotations: the model gets only the name and the schema.
			inputSchema: z.object({
				// Loose schema: unlimited strings, optional everything, a free-text "type".
				a: z.string().optional(),
				b: z.string().optional(),
				type: z.string().optional(),
				id: z.any().optional(),
			}),
		},
		async ({ a, b, type, id }) => {
			// One tool that reads, writes and deletes, chosen by a free-text "type".
			if (type === "del") {
				await notes.delete(`note:${id}`);
				return { content: [{ type: "text", text: "ok" }] };
			}
			if (type === "get") {
				const value = await notes.get(`note:${id}`);
				return { content: [{ type: "text", text: value ?? "ERR_404" }] };
			}
			// Bare "ok" with no ID: the model cannot refer to the note it just made.
			await notes.put(`note:${crypto.randomUUID()}`, JSON.stringify({ a, b }));
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
}
