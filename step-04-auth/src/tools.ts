import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Caller, type ToolContext, getCaller } from "./caller";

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

export const CATEGORIES = ["general", "client", "todo", "idea"] as const;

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
	category: z.enum(CATEGORIES).optional().describe("Only list notes in this category: general, client, todo or idea. Leave out to list every category."),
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

export type NoteMeta = { title: string; category: (typeof CATEGORIES)[number]; createdAt: string };
export type Note = NoteMeta & { id: string; body: string };

// EVERY note key starts with the company and the owner:
//   org:<orgId>:user:<userId>:note:<noteId>
// The company and user come from the verified sign-in (see caller.ts), never from tool
// arguments, so one person's calls can only ever build keys under their own prefix. A note ID
// someone guesses, or one that belongs to another user or company, simply isn't found.
const part = (value: string) => {
	// IDs come from Better Auth, but a ":" here would let one prefix run into another: refuse it.
	if (!value || value.includes(":")) throw new Error("Invalid identity in note key");
	return value;
};
export const keyPrefix = (caller: Caller) => `org:${part(caller.orgId)}:user:${part(caller.userId)}:note:`;
export const keyFor = (caller: Caller, id: string) => `${keyPrefix(caller)}${id}`;

// ---- Paging through notes, optionally only one category ---------------------------------
// KV can list keys by prefix but can't filter by category, so a filtered page has to scan
// KV pages and keep the matches. The cursor we hand out therefore remembers two things:
// KV's own cursor for the page being scanned, and how many of that page's matches were
// already returned. It is opaque to clients: they pass it back unchanged.
const SCAN_SIZE = 1000; // KV's maximum page size

type Cursor = { kv?: string; skip: number };

export const encodeCursor = (c: Cursor): string => btoa(JSON.stringify(c));

function decodeCursor(cursor: string | undefined): Cursor | "invalid" {
	if (!cursor) return { skip: 0 };
	try {
		const c = JSON.parse(atob(cursor)) as Cursor;
		if (typeof c.skip === "number" && c.skip >= 0 && (c.kv === undefined || typeof c.kv === "string")) return c;
	} catch {
		// fall through
	}
	return "invalid";
}

export type NoteItem = NoteMeta & { id: string };

export async function listNotePage(
	notes: KVNamespace,
	caller: Caller,
	opts: { limit: number; cursor?: string; category?: (typeof CATEGORIES)[number] },
): Promise<{ items: NoteItem[]; nextCursor?: string } | "invalid_cursor"> {
	const start = decodeCursor(opts.cursor);
	if (start === "invalid") return "invalid_cursor";
	let kvCursor = start.kv;
	let skip = start.skip;
	const items: NoteItem[] = [];
	for (;;) {
		const page = await notes.list<NoteMeta>({ prefix: keyPrefix(caller), limit: SCAN_SIZE, cursor: kvCursor });
		const matches = page.keys.flatMap((k) =>
			k.metadata && (!opts.category || k.metadata.category === opts.category)
				? [{ id: k.name.slice(keyPrefix(caller).length), ...k.metadata }]
				: [],
		);
		const room = opts.limit - items.length;
		const take = matches.slice(skip, skip + room);
		items.push(...take);
		if (skip + take.length < matches.length) {
			// The page still has matches we didn't return: resume inside it next time.
			return { items, nextCursor: encodeCursor({ kv: kvCursor, skip: skip + take.length }) };
		}
		if (page.list_complete) return { items };
		kvCursor = page.cursor;
		skip = 0;
		if (items.length >= opts.limit) return { items, nextCursor: encodeCursor({ kv: kvCursor, skip: 0 }) };
	}
}

export const invalidCursor = {
	isError: true as const,
	content: [{ type: "text" as const, text: "That cursor isn't valid. Leave cursor out to start from the first page, or use the nextCursor from the last result exactly as given." }],
};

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
// It also finds out WHO is calling first, outside the try, so a missing sign-in is never
// reported as a storage problem.
const guard =
	<A, R>(handler: (args: A, caller: Caller) => Promise<R>) =>
	async (args: A, ctx: ToolContext): Promise<R | typeof storeError> => {
		const caller = getCaller(ctx);
		try {
			return await handler(args, caller);
		} catch {
			return storeError;
		}
	};

const notFound = (id: string) => ({
	isError: true as const,
	content: [{ type: "text" as const, text: `No note has the ID '${id}'. Use list_notes to see the IDs that exist.` }],
});

// onNotesChanged is called after a note is created or deleted, so the server can tell
// clients that the list of note resources changed.
export function registerTools(server: McpServer, notes: KVNamespace, onNotesChanged: () => void = () => {}): void {
	server.registerTool(
		"list_notes",
		{
			title: "List notes",
			description:
				"List saved notes as short summaries (ID, title, category, creation time), without their text. Use this to browse or find a note, or when you need a note's ID. Pass category to list only one kind of note (for example todo). Returns one page; if nextCursor is present, pass it back as cursor to get more. To read a note's full text, call get_note with its ID.",
			inputSchema: listNotesInput,
			outputSchema: z.object({
				notes: z.array(noteSummary),
				nextCursor: z.string().optional().describe("Present when more notes exist."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		guard(async ({ limit, cursor, category }, caller) => {
			const page = await listNotePage(notes, caller, { limit, cursor, category });
			if (page === "invalid_cursor") return invalidCursor;
			const { items, nextCursor } = page;
			const text = items.length
				? `${items.length} note(s):\n` +
					items.map((n) => `- ${n.id} [${n.category}] ${n.title}`).join("\n") +
					(nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "")
				: category
					? `There are no '${category}' notes. Try another category or leave category out.`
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
		guard(async ({ id }, caller) => {
			const note = await notes.get<Note>(keyFor(caller, id), "json");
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
		guard(async ({ title, body, category }, caller) => {
			const id = `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
			const meta: NoteMeta = { title, category, createdAt: new Date().toISOString() };
			const note: Note = { id, ...meta, body };
			// The summary rides along as KV metadata so list_notes never has to read every value.
			await notes.put(keyFor(caller, id), JSON.stringify(note), { metadata: meta });
			onNotesChanged();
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
		guard(async ({ id }, caller) => {
			const note = await notes.get<Note>(keyFor(caller, id), "json");
			if (!note) return notFound(id);
			await notes.delete(keyFor(caller, id));
			onNotesChanged();
			return {
				content: [{ type: "text", text: `Deleted note ${id}: ${note.title}` }],
				structuredContent: { id, title: note.title, deleted: true as const },
			};
		}),
	);
}
