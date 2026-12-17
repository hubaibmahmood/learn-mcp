import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { migrationStatements, resetRateLimits } from "./helpers";

const BASE = "https://learn-mcp-step-05.hubaib.workers.dev";
const DOC = "https://client.example.com/oauth/client.json";

beforeAll(async () => {
	for (const statement of migrationStatements) await env.DB.prepare(statement).run();
});
beforeEach(resetRateLimits);
afterEach(() => vi.restoreAllMocks());

// Makes fetch() answer with `response` and returns the spy, so a test can see how it was called.
const fetchAnswers = (response: Response) => vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

describe("CIMD metadata fetch: redirects", () => {
	// A redirect could send the server from a public address to an internal one, so each is refused.
	it.each([301, 302, 303, 307, 308])("refuses a %i redirect and never follows it", async (status) => {
		const spy = fetchAnswers(new Response(null, { status, headers: { Location: "http://169.254.169.254/latest/meta-data" } }));
		await expect(fetchClientMetadataResource(DOC)).rejects.toThrow("redirect");
		expect(spy).toHaveBeenCalledTimes(1); // asked once, did not go on to the Location
		expect((spy.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
	});

	// Better Auth re-checks a cached document with If-None-Match and expects 304 back.
	it("lets 304 Not Modified through, with the validators it sent", async () => {
		const spy = fetchAnswers(new Response(null, { status: 304 }));
		const response = await fetchClientMetadataResource(DOC, { headers: { "If-None-Match": '"abc"' } });
		expect(response.status).toBe(304);
		expect(new Headers((spy.mock.calls[0]![1] as RequestInit).headers).get("if-none-match")).toBe('"abc"');
	});

	it("returns a normal 200 document", async () => {
		fetchAnswers(Response.json({ client_name: "App", redirect_uris: ["https://app.example.com/cb"] }));
		const response = await fetchClientMetadataResource(DOC);
		expect(response.status).toBe(200);
		expect(((await response.json()) as { client_name: string }).client_name).toBe("App");
	});
});

describe("CIMD metadata fetch: addresses and size", () => {
	it("refuses plain http, other ports, credentials, IP addresses (also disguised ones) and local names", async () => {
		const spy = fetchAnswers(Response.json({}));
		for (const url of [
			"http://client.example.com/c.json",
			"https://client.example.com:8443/c.json",
			"https://user:pass@client.example.com/c.json",
			"https://127.0.0.1/c.json",
			"https://2130706433/c.json", // 127.0.0.1 written as one number
			"https://0x7f.1/c.json", // 127.0.0.1 in hex
			"https://169.254.169.254/c.json", // cloud metadata address
			"https://[::1]/c.json",
			"https://localhost/c.json",
			"https://intranet/c.json",
			"https://db.internal/c.json",
			"https://printer.local/c.json",
		]) {
			await expect(fetchClientMetadataResource(url), url).rejects.toThrow("public https address");
		}
		expect(spy).not.toHaveBeenCalled(); // none of them was even requested
	});

	it("refuses a document bigger than 64 KB", async () => {
		fetchAnswers(new Response("x".repeat(65 * 1024)));
		await expect(fetchClientMetadataResource(DOC)).rejects.toThrow("too large");
	});
});

describe("authorization server", () => {
	it("has no open client registration endpoint", async () => {
		const res = await SELF.fetch(`${BASE}/api/auth/oauth2/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: BASE },
			body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], client_name: "Evil" }),
		});
		expect(res.status).toBeGreaterThanOrEqual(400);
		const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauthClient").first<{ n: number }>();
		expect(stored?.n).toBe(0);
	});

	it("keeps the browser pages out of frames and limits scripts to a per-request nonce", async () => {
		const a = await SELF.fetch(`${BASE}/login`);
		const b = await SELF.fetch(`${BASE}/login`);
		const csp = a.headers.get("content-security-policy")!;
		expect(csp).toContain("default-src 'none'");
		expect(csp).not.toContain("unsafe-inline");
		expect(csp).not.toBe(b.headers.get("content-security-policy")); // a new nonce each time
		expect(a.headers.get("cache-control")).toBe("no-store");
	});

	it("refuses a cross-site request to sign in (CSRF)", async () => {
		const res = await SELF.fetch(`${BASE}/api/auth/sign-in/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
			body: JSON.stringify({ email: "x@example.com", password: "whatever-long-1" }),
		});
		expect(res.status).toBe(403);
	});

	it("sets the session cookie HttpOnly, Secure and SameSite", async () => {
		const res = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: BASE },
			body: JSON.stringify({ name: "C", email: "cookie@example.com", password: "a-long-password-1" }),
		});
		const cookie = res.headers.getSetCookie().find((c) => c.includes("session_token"))!;
		expect(cookie).toMatch(/HttpOnly/i);
		expect(cookie).toMatch(/Secure/i);
		expect(cookie).toMatch(/SameSite=Lax/i);
	});

	it("slows down repeated password guesses (429)", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 15; i++) {
			const res = await SELF.fetch(`${BASE}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: BASE },
				body: JSON.stringify({ email: "nobody@example.com", password: `wrong-password-${i}` }),
			});
			statuses.push(res.status);
		}
		expect(statuses).toContain(429);
	});

	it("rejects a short password", async () => {
		const res = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: BASE },
			body: JSON.stringify({ name: "S", email: "short@example.com", password: "short" }),
		});
		expect(res.status).toBe(400);
	});
});
