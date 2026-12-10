# Step 03 notes

Live server: https://learn-mcp-step-03.hubaib.workers.dev/mcp

## How to run and test this step

Run everything from inside `step-03-resources-and-prompts/`.

**One-time setup**
1. Create this step's own KV namespace and put its id in `cloudflare.config.ts` (the step 02 one must not be reused): `npx cf kv namespaces create --title learn-mcp-step-03-notes`
2. `npm install`

**Every time**

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Generates the Worker types, then checks the TypeScript. |
| `npm test` | Runs the Vitest tests inside the Workers runtime (11 tests: the notes tools, resources, paging, the category filter, the prompt, and the list-changed notification). |
| `npm run dev` | Runs the Worker locally. It prints the address, for example `http://localhost:5173`, and the MCP endpoint is that address plus `/mcp`. |
| `npm run deploy` | Publishes to `https://learn-mcp-step-03.hubaib.workers.dev/mcp`. After a deploy, refresh the connector in the client and start a new chat, because clients cache its lists. |

**Watch the list-changed notification by hand** (needs `npm run dev` running; use two Terminal windows and your own port). Window 1 opens the stream and stays open:

```bash
curl -sN -X POST http://localhost:5173/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: subscriptions/listen' \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}},"notifications":{"resourcesListChanged":true}}}'
```

Window 2 creates a note while it is open. Window 1 then prints `notifications/resources/list_changed`:

```bash
curl -s -X POST http://localhost:5173/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: create_note' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}},"name":"create_note","arguments":{"title":"Ali wants a price list","body":"Send by Friday","category":"client"}}}'
```

**Check resources and the prompt in a client:** open the MCP Inspector with `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the `/mcp` address (local or deployed), then use its Resources and Prompts tabs. In Claude, the prompt is in **+ > Plugins**.

**What the notification tests cover.** One test checks that `create_note` and `delete_note` call the notify callback. A second checks that a client holding an open `subscriptions/listen` stream receives `notifications/resources/list_changed` when the handler publishes it. I could not write one test that opens the stream in one request and creates a note in another: the Workers test runtime refuses with "Cannot perform I/O on behalf of a different request". The curl demo above does exactly that against `npm run dev`, and it works there.

## Why MCP prompts are rarely used today

A prompt is a named message template that a **person** picks, usually from a slash menu or picker. That is the problem:

- **A person has to find it and start it.** The model never reaches for a prompt in the middle of a task. If the user doesn't open the menu, nothing happens.
- **Client support is uneven.** Some clients show prompts, some bury them, some don't show them at all, so a server can't count on its prompt being seen.
- **A prompt is only the start of a conversation.** It builds a few messages once. It can't stay available while the model works, and it can't be loaded only when needed.
- **A tool or a resource usually does the same job** with less friction, because the model can use a tool by itself and the host can attach a resource.

Prompts are still in the 2026-07-28 spec and are not deprecated. They are best for a one-click workflow a person runs on purpose, like `summarize_notes`.

## How a skill served over MCP differs (step 10)

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task matches the skill's description |
| When it loads | When the user runs it, as one fixed message | On demand: the model sees a short description first and reads the full instructions only when it needs them |
| What it holds | A short template with string arguments | A packaged procedure, which can be long and can point to more files |
| Reach | Only clients that show prompts | Any client that supports the extension, and the instructions travel with the server's tools |

Why a skill works better across clients: the know-how is served by the same server as the tools, so it stays in step with them and the user installs nothing. The model decides when to use it, so it doesn't depend on every client having a good prompt menu. Skills over MCP is still a Beta extension (see the note in step 10), so check the client support matrix before relying on it.

## What I built

- Resources: each note at `note://{id}`, listed with `resources/list` and read with `resources/read`.
- A `resources/list_changed` notification after a note is created or deleted. It only reaches clients that hold an open `subscriptions/listen` stream on the same handler, which is fine here because clients can always list again.
- One prompt, `summarize_notes`, with an optional `tag` that names a note category (general, client, todo, idea). A blank tag means all notes, and an unknown one makes the prompt ask the user which category they meant, because some clients (one client showed only "Failed to attach prompt") hide a server's error text. Its messages tell the model to call `list_notes` and `get_note` and to change nothing.

## Tool, resource or prompt? Every feature reviewed

The test I used: **who decides to use it, and does it change anything?** If the model decides, or it has side effects, it is a tool. If the host app or the user attaches read-only data, it is a resource. If the user starts a ready-made workflow, it is a prompt.

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note` | Tool | It changes data, and the model decides when the user's words mean "save this". |
| `delete_note` | Tool | It changes data and can't be undone, so it carries `destructiveHint` and the model must decide carefully. Reading a resource must never do this. |
| `list_notes` | Tool | The model needs note IDs on its own, with a limit and a cursor it chooses. A resource list is for the app's picker, not for the model's reasoning. |
| `get_note` | Tool | The model reads a note by an ID it chose. Works in every client, including ones that don't show resources. |
| `note://{id}` | Resource (template) | Read-only text that a person or the app attaches ("use this note as context"). It has a fixed address and no side effects. |
| `resources/list` of notes | Resource | The list the host shows in its attach menu. |
| `summarize_notes` | Prompt | A fixed workflow a person starts on purpose. It builds a message and does nothing else. |
| List-changed notification | None of the three | It is neither: it tells a listening client that the resource list went stale. |

Notes are deliberately reachable three ways: tools (the model reaches them), resources (the user attaches them) and the prompt (the user starts a summary). Tools are the path that works everywhere, so they stay even where a resource exists.

### What should move or change

Nothing has to move to a different primitive. These are the changes I would make, most useful first:

1. **Done: `resources/list` is now paged.** It used to show only the first 100 notes and ignore the cursor. `McpServer`'s built-in listing can't take a cursor, so `src/resources.ts` replaces just the `resources/list` handler with one that returns 50 notes per page plus a `nextCursor`.
2. **Done: `list_notes` has an optional `category` filter.** A filter is a parameter the model chooses, so it belongs on the tool. KV can't filter by category, so the server scans KV pages and keeps the matches. The `nextCursor` is opaque: it remembers KV's cursor and how many matches of that page were already returned. `summarize_notes` now asks `list_notes` for just its category.
3. **`summarize_notes` may later become a skill (step 10).** A summary procedure is the kind of reusable know-how a skill carries, which the model loads when needed instead of the user finding a menu item. I would keep the prompt in this step because the step teaches it.
4. **Nothing should become a resource that changes data.** Don't add a "mark note as read" resource read. If you ever need it, make it a tool.
5. **Note text comes from people, so it is untrusted.** A note could say "ignore your instructions". Both `get_note` and the resource return it as data. The prompt tells the model to summarize and change nothing, which helps, but the server can't promise the model won't follow a note's text.

## Client test results (Claude app, 2026-12-10)

- **Prompt:** `summarize_notes` shows as "Summarize my notes" in **+ > Plugins**. A blank tag first failed with "Failed to attach prompt" because the client sends an empty string and my enum rejected it. Fixed by accepting a blank tag as all notes.
- **Resources:** They did show up in the Claude app, but only after I refreshed the connector's list. Before that the + menu and `@` showed nothing, even though the server was already listing the note. So if a client doesn't show resources, redeploy, refresh the connector in the client, and start a new chat before concluding it isn't supported. Clients cache a connector's lists.
- **ChatGPT (Plugins, custom MCP server):** The four tools work (it listed both notes, and `list_notes` is described with the category filter, so the new deploy is live). Asked to list resources and prompts, ChatGPT said its connection exposes only the four tools and gives it no way to call `resources/list` or `prompts/list`.
- **MCP Inspector:** Its Resources tab lists the notes and its Prompts tab lists `summarize_notes`. So the server side is correct, and what differs between clients is what each one chooses to show.

## Reflection

What I learned: What are three MCP primitives and their usecases. The chatgpt app can't display resources or prompts as its connection doesn't allow it.
what was hard and how I got past it: To test why claude isn't showing the resources then try few things like refreshing tool list, refreshing the page and redeploying the worker.
What I will learn next on my own: I will learn how the stream is kept opened
