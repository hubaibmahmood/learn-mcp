// Only for `npx auth generate`, which runs in Node and needs an exported `auth` to read the
// plugin list from. It builds the SAME config as the Worker (src/auth.ts) on a throwaway
// in-memory SQLite database (so the CLI can look at it), so the generated tables always match
// the plugins in use. Never imported by the Worker.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

export const auth = createAuth({
	DB: new DatabaseSync(":memory:") as unknown as D1Database,
	BETTER_AUTH_URL: "http://localhost:8787",
	BETTER_AUTH_SECRET: "only-used-to-generate-the-schema-0000000000",
});
