import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		env: {
			NOTES: bindings.kv({
				id: "fe7b067e3a264f8e924207aa1a45a9b0",
			}),
		},
	},
});
