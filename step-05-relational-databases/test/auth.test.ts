import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { migrationStatements, resetRateLimits } from "./helpers";

// The tests get a fresh, empty D1 database, so create Better Auth's tables first (the same
// SQL `cf d1 migrations apply` runs).
beforeAll(async () => {
	for (const statement of migrationStatements) {
		await env.DB.prepare(statement).run();
	}
});

// The address Better Auth is configured with (BETTER_AUTH_URL in cloudflare.config.ts).
const BASE = "https://learn-mcp-step-05.hubaib.workers.dev";

describe("/mcp requires sign-in", () => {
	it("answers 401 with a WWW-Authenticate header that points to the discovery metadata", async () => {
		const res = await SELF.fetch(`${BASE}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
	});

	it("rejects a made-up bearer token", async () => {
		const res = await SELF.fetch(`${BASE}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer not-a-real-token" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(res.status).toBe(401);
	});
});

describe("discovery metadata", () => {
	it("publishes protected resource metadata bound to /mcp", async () => {
		const res = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
		expect(res.status).toBe(200);
		const meta = (await res.json()) as { resource: string; authorization_servers: string[] };
		expect(meta.resource).toBe(`${BASE}/mcp`);
		expect(meta.authorization_servers).toEqual([`${BASE}/api/auth`]);
	});

	it("advertises CIMD but not dynamic client registration", async () => {
		const res = await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
		expect(res.status).toBe(200);
		const meta = (await res.json()) as Record<string, unknown>;
		expect(meta.client_id_metadata_document_supported).toBe(true);
		expect(meta.registration_endpoint).toBeUndefined();
	});
});

describe("sign-in pages", () => {
	it("serve a locked-down login and consent page", async () => {
		for (const path of ["/login", "/consent"]) {
			const res = await SELF.fetch(`${BASE}${path}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		}
	});
});

describe("first sign-in creates a personal company", () => {
	it("makes the new user the admin of their own company and sets it active", async () => {
		await resetRateLimits();
		const signUp = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: BASE },
			body: JSON.stringify({ name: "Ali", email: "ali@example.com", password: "a-long-password-1" }),
		});
		expect(signUp.status).toBe(200);
		const { user } = (await signUp.json()) as { user: { id: string } };

		const member = await env.DB.prepare('SELECT role, organizationId FROM member WHERE userId = ?').bind(user.id).first<{ role: string; organizationId: string }>();
		expect(member?.role).toBe("admin");
		const session = await env.DB.prepare('SELECT activeOrganizationId FROM session WHERE userId = ?').bind(user.id).first<{ activeOrganizationId: string }>();
		expect(session?.activeOrganizationId).toBe(member?.organizationId);
	});
});
