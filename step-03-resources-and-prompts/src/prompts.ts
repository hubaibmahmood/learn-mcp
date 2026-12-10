import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CATEGORIES } from "./tools";

// A prompt is a message template a PERSON picks (a slash menu or a picker), not something
// the model calls. It only builds messages: no side effects, no data read here. The model
// does the reading, with the notes tools and note:// resources the server already offers.
//
// Prompt arguments are always strings, so `tag` is a string checked against the categories
// (the only label a note has).

export function registerPrompts(server: McpServer): void {
	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Ask for a short summary of the user's saved notes, optionally only one category (general, client, todo or idea).",
			// A plain string, not an enum: clients send "" for a blank field, and some hide the
			// server's error text ("Failed to attach prompt"). So we accept any text here and
			// handle a blank or unknown value ourselves, in words the user can act on.
			argsSchema: z.object({
				tag: z
					.string()
					.max(50)
					.optional()
					.describe("Optional. Only summarize notes in this category: general, client, todo or idea. Leave blank for all notes."),
			}),
		},
		({ tag: rawTag }) => {
			const typed = rawTag?.trim().toLowerCase() ?? "";
			// Blank means "all notes".
			const tag = (CATEGORIES as readonly string[]).includes(typed) ? (typed as (typeof CATEGORIES)[number]) : undefined;
			if (typed && !tag) {
				// Unknown category: don't fail (the client may not show why). Ask the user instead.
				return {
					description: "Unknown category",
					messages: [
						{
							role: "user" as const,
							content: {
								type: "text" as const,
								text: `I asked to summarize my notes in the category '${rawTag?.trim()}', but notes only have these categories: ${CATEGORIES.join(", ")}. Don't summarize anything yet. Ask me which category I meant, or whether I want all my notes.`,
							},
						},
					],
				};
			}
			const scope = tag ? `the notes in the '${tag}' category` : "all of my notes";
			const find = tag
				? `Call list_notes with category '${tag}' so it returns only those notes.`
				: "Call list_notes to find my notes.";
			return {
				description: tag ? `Summary of '${tag}' notes` : "Summary of all notes",
				messages: [
					{
						role: "user" as const,
						content: {
							type: "text" as const,
							text: [
								`Please summarize ${scope}.`,
								"",
								`1. ${find} If it returns a nextCursor, call it again until you have every page.`,
								"2. Read each note's full text with get_note (or attach its note:// resource if you can). Don't guess from titles alone.",
								"3. Write a short summary: one line per note, grouped by category, then the follow-ups I should act on (notes in 'todo', or that mention a deadline).",
								"4. If there are no matching notes, say so plainly and don't invent any.",
								"",
								"This is read-only: don't create, change or delete any notes.",
							].join("\n"),
						},
					},
				],
			};
		},
	);
}
