import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts: the model reads them to decide
// which tool to call, so each description says what the tool does, when to use it,
// and when NOT to.
//
// WHY KV AND NOT MEMORY: once the server is online, Cloudflare runs many copies
// ("isolates") of this Worker in many places and starts and stops them whenever it
// likes. A Map or variable would live in ONE copy only, so a note created by one
// request would be missing when another copy answers the next one, and would vanish
// whenever its copy is recycled. Workers KV is shared by every copy, so every note
// lives there. KV is eventually consistent (a write can take up to about a minute to
// show in other regions), which is fine for notes.

const CATEGORIES = ["general", "client", "todo", "idea"] as const;

const noteId = z
	.string()
	.regex(/^note_[0-9a-f]{12}$/, "A note ID looks like 'note_1a2b3c4d5e6f'")
	.describe("The note's ID, for example 'note_1a2b3c4d5e6f'. Get it from list_notes or create_note.");

const noteSummary = z.object({
	id: z.string(),
	title: z.string(),
	category: z.enum(CATEGORIES),
	createdAt: z.string().describe("ISO 8601 creation time."),
});

const noteFull = noteSummary.extend({ body: z.string() });

const listNotesInput = z.object({
	limit: z.number().int().min(1, "limit must be at least 1").max(50, "limit is at most 50: use nextCursor to get more notes").default(20).describe("Maximum number of notes to return (1 to 50). Defaults to 20."),
	cursor: z
		.string()
		.max(1024)
		.optional()
		.describe("The nextCursor from a previous list_notes result, to get the next page. Leave out for the first page."),
});

const getNoteInput = z.object({ id: noteId });

const createNoteInput = z.object({
	title: z.string().trim().min(1, "title can't be empty: give the note a short title").max(100, "title is too long: use at most 100 characters").describe("A short title, for example 'Ali at Karachi Foods wants a price list'."),
	body: z.string().trim().min(1, "body can't be empty: write the note's text").max(5000, "body is too long: use at most 5000 characters, or split it into several notes").describe("The full text of the note."),
	category: z
		.enum(CATEGORIES)
		.default("general")
		.describe("'client' for notes about a customer, 'todo' for a follow-up task, 'idea' for ideas, otherwise 'general'."),
});

const deleteNoteInput = z.object({ id: noteId });

type NoteMeta = { title: string; category: (typeof CATEGORIES)[number]; createdAt: string };
type Note = NoteMeta & { id: string; body: string };

const KEY_PREFIX = "note:";
const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

// KV can fail (a network error, a rate limit). Turn that into an error the model can act on
// instead of an opaque failure.
const storeError = {
	isError: true as const,
	content: [
		{
			type: "text" as const,
			text: "The notes store is temporarily unavailable, so nothing was changed by this call. Try the same call again in a moment. If it keeps failing, tell the user.",
		},
	],
};

// Wraps a handler so a storage failure becomes storeError.
const guard =
	<A, R>(handler: (args: A) => Promise<R>) =>
	async (args: A): Promise<R | typeof storeError> => {
		try {
			return await handler(args);
		} catch {
			return storeError;
		}
	};

const notFound = (id: string) => ({
	isError: true as const,
	content: [{ type: "text" as const, text: `No note has the ID '${id}'. Use list_notes to see the IDs that exist.` }],
});

export function registerTools(server: McpServer, notes: KVNamespace): void {
	server.registerTool(
		"list_notes",
		{
			title: "List notes",
			description:
				"List saved notes as short summaries (ID, title, category, creation time), without their text. Use this to browse or find a note, or when you need a note's ID. Returns one page; if nextCursor is present, pass it back as cursor to get more. To read a note's full text, call get_note with its ID.",
			inputSchema: listNotesInput,
			outputSchema: z.object({
				notes: z.array(noteSummary),
				nextCursor: z.string().optional().describe("Present when more notes exist."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		guard(async ({ limit, cursor }) => {
			const page = await notes.list<NoteMeta>({ prefix: KEY_PREFIX, limit, cursor });
			const items = page.keys.flatMap((k) =>
				k.metadata ? [{ id: k.name.slice(KEY_PREFIX.length), ...k.metadata }] : [],
			);
			const nextCursor = page.list_complete ? undefined : page.cursor;
			const text = items.length
				? `${items.length} note(s):\n` +
					items.map((n) => `- ${n.id} [${n.category}] ${n.title}`).join("\n") +
					(nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "")
				: "There are no notes yet. Use create_note to add one.";
			return { content: [{ type: "text", text }], structuredContent: { notes: items, nextCursor } };
		}),
	);

	server.registerTool(
		"get_note",
		{
			title: "Get a note",
			description:
				"Read one note's full text by its ID. Use this after list_notes or create_note gave you an ID, when the user wants to read, quote or act on a note. Does not search: if you don't have the ID, call list_notes first.",
			inputSchema: getNoteInput,
			outputSchema: noteFull,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		guard(async ({ id }) => {
			const note = await notes.get<Note>(keyFor(id), "json");
			if (!note) return notFound(id);
			return {
				content: [{ type: "text", text: `${note.title} [${note.category}]\n\n${note.body}` }],
				structuredContent: note,
			};
		}),
	);

	server.registerTool(
		"create_note",
		{
			title: "Create a note",
			description:
				"Add a new note to the user's notes app and return its ID. Use this when the user asks to jot down, write down, add or save a note. This is the notes server's own storage, not the assistant's memory. Always creates a new note; it cannot edit an existing one. To remove a note, use delete_note.",
			inputSchema: createNoteInput,
			outputSchema: noteFull,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		guard(async ({ title, body, category }) => {
			const id = `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
			const meta: NoteMeta = { title, category, createdAt: new Date().toISOString() };
			const note: Note = { id, ...meta, body };
			// The summary rides along as KV metadata so list_notes never has to read every value.
			await notes.put(keyFor(id), JSON.stringify(note), { metadata: meta });
			return { content: [{ type: "text", text: `Created note ${id}: ${title}` }], structuredContent: note };
		}),
	);

	server.registerTool(
		"delete_note",
		{
			title: "Delete a note",
			description:
				"Permanently delete one note by its ID. This cannot be undone. Use it only when the user clearly asks to delete or remove that note; if you only have a description, find the ID with list_notes and confirm which note is meant.",
			inputSchema: deleteNoteInput,
			outputSchema: z.object({ id: z.string(), title: z.string(), deleted: z.literal(true) }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		guard(async ({ id }) => {
			const note = await notes.get<Note>(keyFor(id), "json");
			if (!note) return notFound(id);
			await notes.delete(keyFor(id));
			return {
				content: [{ type: "text", text: `Deleted note ${id}: ${note.title}` }],
				structuredContent: { id, title: note.title, deleted: true as const },
			};
		}),
	);
}
