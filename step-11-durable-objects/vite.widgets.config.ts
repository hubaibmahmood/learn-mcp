import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds the widgets, separately from the Worker (vite.config.ts is the Worker's). The result is ONE html file,
// widgets/dist/app.html, with React, the ext-apps code and the CSS inlined, because the widget's iframe may not load
// anything from outside. The Worker imports that file as text and serves it as the ui:// resources.
export default defineConfig({
	root: resolve(import.meta.dirname, "widgets"),
	plugins: [react(), viteSingleFile()],
	build: {
		outDir: "dist",
		emptyOutDir: true,
		rollupOptions: { input: resolve(import.meta.dirname, "widgets/app.html") },
	},
});
