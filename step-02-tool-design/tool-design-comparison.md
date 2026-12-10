# Bad vs good tool design: `do_data` vs `create_note`

The same job (saving a note) written twice. The bad version is `do_data` in `src/bad-tools.ts`, which is never registered or deployed. The good version is `create_note` in `src/tools.ts`.

The model never sees your code. It sees only a tool's **name, description, input schema and annotations**, and it chooses a tool and fills in the arguments from those alone. Everything below follows from that.

| | Bad: `do_data` | Good: `create_note` |
|---|---|---|
| **Name** | Says nothing: not about notes, not about saving | A verb and a noun that match what the user says ("save a note") |
| **Description** | None, so the model guesses from the name | "Save a new note and return its ID. Use this when the user asks to write down, save or remember something... To remove a note, use delete_note." |
| **Inputs** | `a`, `b`, `type`, `id`: all optional, unlimited, meaningless names | `title` (1 to 100 chars), `body` (1 to 5000), `category` as an enum, with a description for each |
| **Choosing an action** | Free-text `type`: the model must guess that `"del"` deletes | One tool per action, so the tool you pick is the action |
| **Result** | `"ok"` | Text summary plus structured note with its `id` |
| **Errors** | `"ERR_404"` as normal text | `isError` plus "Use list_notes to see the IDs that exist" |
| **Annotations** | None: the host assumes the worst for every call | Read, write and destructive hints set per tool |

## Why the good version is called correctly more often

1. **The model can find it.** A user says "remember that Ali wants a price list". The model matches that against tool names and descriptions. "Save a new note... when the user asks to write down, save or remember something" matches. `do_data` matches nothing, so the model may skip it, pick another tool, or answer without saving.
2. **The model fills in the right arguments.** With `title`, `body` and an enum `category`, the model knows what goes where. With `a` and `b`, it must guess, and it guesses differently each time. Limits and enums also stop invalid calls early with a message saying what to fix.
3. **A wrong call is one step from the right one.** `do_data` hides reading, creating and deleting behind a free-text `type`. A wrong guess (`"remove"`, `"delete"`, `"del"`) silently does the wrong thing or nothing. Separate tools make each choice explicit, and a host can ask for confirmation only on `delete_note`.
4. **The model can follow up.** `"ok"` gives the model no ID, so it cannot read or delete the note it just created. `create_note` returns the ID and the note.
5. **The model recovers from mistakes.** A good error says what went wrong and which tool fixes it. `"ERR_404"` leaves the model to guess, and it may tell the user the server is down.

## A caveat

This explains why the good version should do better. It is not a measurement. To measure it, register each version in a separate test server and give Claude and ChatGPT the same five user-style prompts without naming a tool, as the step README suggests. Count how often each version is picked, with the right arguments.
