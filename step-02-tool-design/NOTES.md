# Step 02 notes

Live MCP URL: https://learn-mcp-step-02.hubaib.workers.dev/mcp

A stateless remote MCP server on Cloudflare Workers with a notes toolset: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in a Workers KV namespace bound as `NOTES`. Screenshots of the model choosing the right notes tool are in `claude.png` and `chatgpt.png`.

## How it works

- `src/index.ts` creates the handler once with `createMcpHandler(createServer)`. The factory builds a new `McpServer` for every request and passes it the `NOTES` KV namespace.
- `src/tools.ts` registers the four tools with Zod 4 input and output schemas. Each returns a short text summary plus `structuredContent`.
- Notes are stored under the key `note:<id>`. The title, category and creation time are kept as KV metadata, so `list_notes` never has to read every note.
- `src/bad-tools.ts` is a deliberately badly designed `create_note` (`do_data`). It is not registered or deployed. `tool-design-comparison.md` explains why the good version is called correctly more often.
- `test/concurrency.test.ts` covers create, get, list and delete, a malformed ID, and 20 concurrent creates that each read back their own text.

## Why KV and not memory

Cloudflare runs many copies of the Worker and starts and stops them at will. A variable or `Map` lives in one copy only, so a note saved by one request can be missing from the next, and it disappears when its copy is recycled. KV is shared by every copy. It is eventually consistent, so a write can take up to about a minute to show in other regions, which is fine for notes.

## Tool design

- Each tool has a title, a description that says when to use it, tight limits (ID pattern, title 1 to 100, body 1 to 5000, a `category` enum) and annotations.
- Read tools set `readOnlyHint`. `delete_note` sets `destructiveHint`. These are hints: the host decides what to do with them. ChatGPT asked before deleting; in Claude it depends on the connector's permission setting.
- Errors come back as `isError` results that say what to do next, for example "Use list_notes to see the IDs that exist", instead of throwing. A KV failure returns a retry message.
- ChatGPT saved a note to its own Memory instead of calling `create_note` when the description said "remember". The description now says "jot down, write down, add or save a note" and "not the assistant's memory".

## Run it locally

Use Node 24 and run everything from `step-02-tool-design/`.

```bash
nvm use 24.24.0
npm install
npm run dev
```

The MCP endpoint is `http://localhost:8787/mcp`. Local runs use a simulated KV, so nothing touches your real namespace.

## Try it in the MCP Inspector

The MCP Inspector is a web page for calling a server's tools by hand, without a model, so you can check a tool before Claude or ChatGPT ever sees it.

```bash
npx @modelcontextprotocol/inspector
```

Open the address it prints, choose **Streamable HTTP** as the transport, enter `http://localhost:8787/mcp` (with `npm run dev` running) or the live URL above, and connect. Then open the **Tools** tab:

- Check that the four tools are listed, with their descriptions, input schemas and annotations.
- Run `create_note`, copy the `id` from the result, then run `get_note`, `list_notes` and `delete_note` with it. Each result shows the text summary and the structured content.
- Send a bad call on purpose, such as `get_note` with `id` set to `nope` or a `note_` ID that doesn't exist, and check you get a clear error message and not a crash.

Against the live URL this uses the real KV namespace, so delete any test notes afterwards.

## Test it

```bash
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Workers runtime
```

## Deploy it

Create the KV namespace once, then put its `id` in `wrangler.jsonc`:

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
```

```bash
npm run deploy
```

Redeploying uses the same command. The notes stay in KV.

## Practice

Practice: (write your answers here, for example 1 B, 2 D, 3 A, ...)

## Reflection

What I learned: that annotations are hints and the host decides. The server can't make a host ask, so for destructive actions a server that matters should confirm itself.
What was hard and how I got past it: Nothing felt hard.
What I will learn next: Will work on the remaining steps.
