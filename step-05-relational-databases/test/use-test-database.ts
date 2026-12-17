import { env } from "cloudflare:test";
import { inject } from "vitest";

// Every test file's Worker reads DATABASE_URL like production does; here it is the run's own database.
(env as { DATABASE_URL: string }).DATABASE_URL = inject("databaseUrl");
