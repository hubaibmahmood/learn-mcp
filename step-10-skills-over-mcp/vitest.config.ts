import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
	plugins: [cloudflareTest({ config: true, remoteBindings: false })],
	test: {
		// Runs once in Node before the tests: creates a database that only this test run owns.
		globalSetup: ["./test/global-setup.ts"],
		// Runs in the Worker before each test file: points the Worker's DATABASE_URL at that database.
		setupFiles: ["./test/use-test-database.ts"],
	},
});
