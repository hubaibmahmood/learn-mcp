import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { migrationStatements, resetRateLimits } from "./helpers";

// Walks the same steps Claude does when it connects: authorize, sign in, choose a company,
// consent, exchange the code for a token, then call /mcp with it.
const BASE = "https://learn-mcp-step-06.hubaib.workers.dev";
const REDIRECT = "https://app.example.com/callback";

beforeAll(async () => {
	for (const statement of migrationStatements) await env.DB.prepare(statement).run();
});

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Keeps only the signed query parameters, like Better Auth's browser client (see src/pages.ts).
function oauthQuery(url: URL): string {
	const names = new Set(url.searchParams.getAll("ba_param"));
	const out = new URLSearchParams();
	for (const [k, v] of url.searchParams.entries()) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
	return out.toString();
}

// A signed-in person (their cookie) and a registered app, for tests that start mid-flow.
async function signedInWithClient(email: string) {
	await resetRateLimits();
	const signUp = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: BASE },
		body: JSON.stringify({ name: "Test", email, password: "a-long-password-1" }),
	});
	const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
	const clientId = `client-${crypto.randomUUID()}`;
	await env.DB.prepare(
		`INSERT INTO oauthClient (id, clientId, redirectUris, tokenEndpointAuthMethod, grantTypes, responseTypes, scopes, requirePKCE, name, createdAt, updatedAt)
		 VALUES (?, ?, ?, 'none', '["authorization_code"]', '["code"]', '["openid"]', 1, 'Test app', ?, ?)`,
	).bind(crypto.randomUUID(), clientId, JSON.stringify([REDIRECT]), Date.now(), Date.now()).run();
	return { cookie, clientId };
}

async function connect(email: string): Promise<{ accessToken: string; userId: string; orgId: string }> {
	await resetRateLimits();
	// 1. A person signs up (their session cookie stands in for "signed in in the browser").
	const signUp = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: BASE },
		body: JSON.stringify({ name: "Test", email, password: "a-long-password-1" }),
	});
	expect(signUp.status).toBe(200);
	const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
	const userId = ((await signUp.json()) as { user: { id: string } }).user.id;
	const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: cookie }, body: JSON.stringify(body) });

	// 2. A registered app (stored directly here; Claude's is fetched by CIMD).
	const clientId = `client-${crypto.randomUUID()}`;
	await env.DB.prepare(
		`INSERT INTO oauthClient (id, clientId, redirectUris, tokenEndpointAuthMethod, grantTypes, responseTypes, scopes, requirePKCE, name, createdAt, updatedAt)
		 VALUES (?, ?, ?, 'none', '["authorization_code","refresh_token"]', '["code"]', '["openid","offline_access"]', 1, 'Test app', ?, ?)`,
	).bind(crypto.randomUUID(), clientId, JSON.stringify([REDIRECT]), Date.now(), Date.now()).run();
	await env.DB.prepare("INSERT OR IGNORE INTO oauthClientResource (id, clientId, resourceId, createdAt) VALUES (?, ?, ?, ?)")
		.bind(crypto.randomUUID(), clientId, `${BASE}/mcp`, Date.now()).run();

	// 3. Authorize with PKCE. Signed in but with no company chosen yet, so Better Auth must
	//    send us to the company page.
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer);
	const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	const authorize = new URL(`${BASE}/api/auth/oauth2/authorize`);
	authorize.search = new URLSearchParams({
		client_id: clientId, response_type: "code", redirect_uri: REDIRECT, scope: "openid offline_access", state: "s1",
		code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp`,
	}).toString();
	const first = await SELF.fetch(authorize, { redirect: "manual", headers: { Cookie: cookie } });
	expect(first.status).toBe(302);
	const next = new URL(first.headers.get("location")!, BASE);
	expect(next.pathname).toBe("/select-company");
	const query = oauthQuery(next);

	// 4. Choose the company (what /select-company does), then continue.
	const orgs = (await (await SELF.fetch(`${BASE}/api/auth/organization/list`, { headers: { Cookie: cookie } })).json()) as { id: string }[];
	expect(orgs).toHaveLength(1);
	const orgId = orgs[0]!.id;
	expect((await SELF.fetch(`${BASE}/api/auth/organization/set-active`, json({ organizationId: orgId }))).status).toBe(200);
	const cont = (await (await SELF.fetch(`${BASE}/api/auth/oauth2/continue`, json({ postLogin: true, oauth_query: query }))).json()) as { url: string };
	const afterContinue = new URL(cont.url, BASE);

	// 5. Consent, then the redirect carries the code.
	let codeUrl = afterContinue;
	if (afterContinue.pathname === "/consent") {
		const consent = (await (await SELF.fetch(`${BASE}/api/auth/oauth2/consent`, json({ accept: true, oauth_query: oauthQuery(afterContinue) }))).json()) as { url: string };
		codeUrl = new URL(consent.url, BASE);
	}
	const code = codeUrl.searchParams.get("code");
	expect(code, `expected a code in ${codeUrl}`).toBeTruthy();

	// 6. Exchange the code for tokens.
	const tokenRes = await SELF.fetch(`${BASE}/api/auth/oauth2/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
	});
	const tokens = (await tokenRes.json()) as { access_token?: string };
	expect(tokenRes.status, JSON.stringify(tokens)).toBe(200);
	return { accessToken: tokens.access_token!, userId, orgId };
}

async function callWhoami(accessToken: string, args: Record<string, unknown> = {}) {
	return SELF.fetch(`${BASE}/mcp`, {
		method: "POST",
		// The MCP handler checks the Host header on workers.dev addresses; a real request always has one.
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}`, Host: new URL(BASE).host },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: args } }),
	});
}

async function resultOf(res: Response) {
	const text = await res.text();
	const data = text.split("\n").find((l) => l.startsWith("data: "));
	return JSON.parse(data!.slice(6)).result as { structuredContent: { userId: string; orgId: string; role: string } };
}

describe("a connected app calling /mcp", () => {
	it("knows the user, the chosen company and the current role, and follows a demotion and a removal", async () => {
		const { accessToken, userId, orgId } = await connect("owner@example.com");

		const res = await callWhoami(accessToken);
		expect(res.status, await res.clone().text()).toBe(200);
		expect((await resultOf(res)).structuredContent).toEqual({ userId, orgId, role: "admin" });

		// Demoted: the same token now reports the new role, because the role is looked up per request.
		await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();
		expect((await resultOf(await callWhoami(accessToken))).structuredContent.role).toBe("member");

		// Removed: the same still-valid token is refused with 403.
		await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();
		const removed = await callWhoami(accessToken);
		expect(removed.status).toBe(403);
	});

	it("refuses a token whose signature was changed", async () => {
		const { accessToken } = await connect("tamper@example.com");
		// Change a character in the MIDDLE of the signature. (The last character of a base64url string
		// can hold unused bits, so changing only that one can leave the decoded signature the same.)
		const [header, payload, signature] = accessToken.split(".") as [string, string, string];
		const mid = Math.floor(signature.length / 2);
		const swapped = signature[mid] === "A" ? "B" : "A";
		const res = await callWhoami(`${header}.${payload}.${signature.slice(0, mid)}${swapped}${signature.slice(mid + 1)}`);
		expect(res.status).toBe(401);
	});

	it("never redirects the code to a redirect_uri that was not registered", async () => {
		const { cookie, clientId } = await signedInWithClient("redirect@example.com");
		const url = new URL(`${BASE}/api/auth/oauth2/authorize`);
		url.search = new URLSearchParams({
			client_id: clientId, response_type: "code", redirect_uri: "https://evil.example/callback", scope: "openid", state: "s",
			code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: `${BASE}/mcp`,
		}).toString();
		const res = await SELF.fetch(url, { redirect: "manual", headers: { Cookie: cookie } });
		expect(res.headers.get("location") ?? "").not.toContain("evil.example");
		expect(res.headers.get("location") ?? "").not.toContain("code=");
	});

	it("ignores a company or user passed as a tool argument", async () => {
		const { accessToken, userId, orgId } = await connect("other@example.com");
		const res = await callWhoami(accessToken, { orgId: "org_somebody_else", userId: "user_somebody_else" });
		// whoami declares no arguments, so the SDK rejects them; whatever it does, they never reach the result.
		const text = await res.text();
		expect(text).not.toContain("somebody_else\",\"role");
		const ok = await resultOf(await callWhoami(accessToken));
		expect(ok.structuredContent).toEqual({ userId, orgId, role: "admin" });
	});
});
