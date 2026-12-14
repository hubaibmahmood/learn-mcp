import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { getCaller } from "./caller";
import { keyFor, listNotePage, type Note } from "./tools";

// Resources are READ-ONLY data the host app or user chooses to attach (the model does not
// decide). Each note is one resource at note://<id>. Reading never changes anything, so a
// resource can't create or delete notes: that stays with the tools.

const RESOURCE_PAGE_SIZE = 50;
const NOTE_ID = /^note_[0-9a-f]{12}$/;

// Same plain-text rendering for every client: title, category, then the body.
function renderNote(note: Note): string {
	return `# ${note.title}\n\nCategory: ${note.category}\nCreated: ${note.createdAt}\n\n${note.body}\n`;
}

export function registerResources(server: McpServer, notes: KVNamespace): void {
	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			// undefined: the listing is done by the paged resources/list handler below,
			// because a template's list callback can't take a cursor.
			list: undefined,
		}),
		{
			title: "Note",
			description: "One saved note, as text. Attach it to give the conversation that note's content.",
			mimeType: "text/markdown",
		},
		// resources/read
		async (uri, variables, ctx) => {
			const caller = getCaller(ctx);
			const id = String(variables.id);
			// Validate the id before it touches a KV key.
			if (!NOTE_ID.test(id)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `'${id}' is not a note ID. A note ID looks like 'note_1a2b3c4d5e6f'.`);
			const note = await notes.get<Note>(keyFor(caller, id), "json");
			// A missing note must be an error, never an empty contents array.
			if (!note) throw new ResourceNotFoundError(uri.href, `No note has the ID '${id}'.`);
			return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderNote(note) }] };
		},
	);

	// resources/list, paged. McpServer's built-in listing returns everything its callbacks
	// give and ignores the cursor, so we replace that one handler with a paged version.
	// Each page is small, and nextCursor lets the client ask for the next one.
	server.server.setRequestHandler("resources/list", async (request, ctx) => {
		const page = await listNotePage(notes, getCaller(ctx), { limit: RESOURCE_PAGE_SIZE, cursor: request.params?.cursor });
		if (page === "invalid_cursor") throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor");
		return {
			resources: page.items.map((n) => ({
				uri: `note://${n.id}`,
				name: n.title,
				title: n.title,
				description: `A ${n.category} note, created ${n.createdAt}`,
				mimeType: "text/markdown",
			})),
			nextCursor: page.nextCursor,
		};
	});
}
