import { describe, expect, it } from "vitest";
// The output of `npm run build:widgets` (npm test builds it first). It must be one file the server can serve as a ui:// resource.
import widgetHtml from "../widgets/dist/app.html?raw";

describe("the widget bundle", () => {
	it("is one HTML document with its script and styles inline", () => {
		expect(widgetHtml).toMatch(/^<!doctype html>/i);
		expect(widgetHtml).toContain('<script type="module"');
		expect(widgetHtml).toContain("<style");
		expect(widgetHtml).toContain('<div id="root"></div>');
	});

	it("loads nothing from outside: no script, stylesheet, image or frame by address", () => {
		// The widget's iframe blocks outside origins unless the server declares them, and this server declares none.
		expect(widgetHtml).not.toMatch(/<script[^>]*\ssrc=/i);
		expect(widgetHtml).not.toMatch(/<link[^>]*\shref=/i);
		expect(widgetHtml).not.toMatch(/<(img|iframe|source|video|audio)[^>]*\ssrc=["']?https?:/i);
	});

	it("stays small enough to ship inside the Worker", () => {
		expect(widgetHtml.length).toBeLessThan(1_000_000);
	});
});
