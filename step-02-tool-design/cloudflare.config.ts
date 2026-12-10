import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-09",
		entrypoint: "src/index.ts",
		env: {
			NOTES: bindings.kv({
				id: "1987dcf62b3c4703a08839a46dc5bf4e",
			}),
		},
	},
});
