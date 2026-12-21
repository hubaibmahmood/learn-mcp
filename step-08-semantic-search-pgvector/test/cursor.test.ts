import { describe, expect, it } from "vitest";
import { openCursor, sealCursor } from "../src/cursor";

// Sealed page cursors (src/cursor.ts): made for one company, one person and one tool, and for nobody else.

const SECRET = "a-test-secret-that-is-long-enough-0001";
const ann = { orgId: "org_a", userId: "user_ann" };
const position = { d: "2026-12-01", i: 42 };
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

describe("a sealed cursor", () => {
	it("gives back exactly the position it was made with, to the person it was made for", async () => {
		const cursor = await sealCursor(SECRET, ann, "list_orders", position, NOW);
		expect(await openCursor(SECRET, ann, "list_orders", cursor, NOW)).toEqual(position);
		expect(await openCursor(SECRET, ann, "list_orders", cursor, NOW + HOUR - 1)).toEqual(position);
	});

	it("is opaque text with no company, person or date a model could read or change", async () => {
		const cursor = await sealCursor(SECRET, ann, "list_orders", position, NOW);
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		expect(cursor).not.toContain("org_a");
		expect(cursor).not.toContain("2026-12-01");
	});

	it("is refused for another company, another person in the same company, and another tool", async () => {
		const cursor = await sealCursor(SECRET, ann, "list_orders", position, NOW);
		expect(await openCursor(SECRET, { orgId: "org_b", userId: "user_ann" }, "list_orders", cursor, NOW)).toBeNull();
		expect(await openCursor(SECRET, { orgId: "org_a", userId: "user_bob" }, "list_orders", cursor, NOW)).toBeNull();
		expect(await openCursor(SECRET, { orgId: "org_b", userId: "user_bob" }, "list_orders", cursor, NOW)).toBeNull();
		expect(await openCursor(SECRET, ann, "list_notes", cursor, NOW)).toBeNull();
	});

	it("is refused after an hour, and after the secret changed", async () => {
		const cursor = await sealCursor(SECRET, ann, "list_orders", position, NOW);
		expect(await openCursor(SECRET, ann, "list_orders", cursor, NOW + HOUR + 1)).toBeNull();
		expect(await openCursor("another-secret-entirely-0000000000", ann, "list_orders", cursor, NOW)).toBeNull();
	});

	it("is refused when any character of the position, the person or the signature is changed", async () => {
		const cursor = await sealCursor(SECRET, ann, "list_orders", position, NOW);
		const [body, signature] = cursor.split(".") as [string, string];
		// Change every position of the body and a spread of positions of the signature, one at a time.
		for (let i = 0; i < body.length; i++) {
			const swapped = body[i] === "A" ? "B" : "A";
			expect(await openCursor(SECRET, ann, "list_orders", `${body.slice(0, i)}${swapped}${body.slice(i + 1)}.${signature}`, NOW), `body char ${i}`).toBeNull();
		}
		for (let i = 0; i < signature.length - 1; i += 3) {
			const swapped = signature[i] === "A" ? "B" : "A";
			expect(await openCursor(SECRET, ann, "list_orders", `${body}.${signature.slice(0, i)}${swapped}${signature.slice(i + 1)}`, NOW), `signature char ${i}`).toBeNull();
		}
	});

	it("refuses a forged cursor for the right person, with the right shape but made without the secret", async () => {
		const forgedBody = btoa(JSON.stringify({ v: 1, t: "list_orders", o: "org_a", u: "user_ann", x: NOW + HOUR, p: position })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const fakeSignature = btoa(String.fromCharCode(...new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		expect(await openCursor(SECRET, ann, "list_orders", `${forgedBody}.${fakeSignature}`, NOW)).toBeNull();
		// A cursor signed with a DIFFERENT person's key is just as useless.
		const other = await sealCursor("someone-elses-secret-0123456789", ann, "list_orders", position, NOW);
		expect(await openCursor(SECRET, ann, "list_orders", other, NOW)).toBeNull();
	});

	it("refuses an old-style cursor (date and id only), garbage, and empty or oversized input, without throwing", async () => {
		const old = btoa(JSON.stringify({ d: "2026-12-01", i: 42 })).replace(/=+$/, "");
		for (const bad of [old, "", ".", "..", "a.b", "a.b.c", "not-a-cursor", "%%%.%%%", `${"A".repeat(5000)}.${"B".repeat(43)}`, "\u0000", "e30.", ".e30", "e30.e30"]) {
			expect(await openCursor(SECRET, ann, "list_orders", bad, NOW), JSON.stringify(bad.slice(0, 20))).toBeNull();
		}
	});

	it("needs a secret: it never signs with an empty one", async () => {
		await expect(sealCursor("", ann, "list_orders", position, NOW)).rejects.toThrow();
		await expect(openCursor("", ann, "list_orders", "a.b", NOW)).resolves.toBeNull();
	});
});
