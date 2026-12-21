import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { resetRateLimits } from "../helpers";

// The same steps Claude takes when it connects (authorize, sign in, choose a company, consent, token), split into pieces so
// a test can stop, tamper or ask for a company the person doesn't belong to. test/connect.test.ts has the happy path in one piece.

export const BASE = "https://learn-mcp-step-07.hubaib.workers.dev";
export const REDIRECT = "https://app.example.com/callback";
const PASSWORD = "a-long-password-1";

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Keeps only the signed query parameters, like Better Auth's browser client (see src/pages.ts).
function oauthQuery(url: URL): string {
	const names = new Set(url.searchParams.getAll("ba_param"));
	const out = new URLSearchParams();
	for (const [k, v] of url.searchParams.entries()) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
	return out.toString();
}

const post = (cookie: string, body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: cookie }, body: JSON.stringify(body) });

export type Person = { email: string; cookie: string; userId: string; /** their own "personal company", created at sign-in */ personalOrgId: string };

/** Signs a person up. Better Auth gives them a personal company of their own, of which they are the admin. */
export async function signUp(email: string): Promise<Person> {
	await resetRateLimits();
	const res = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: BASE },
		body: JSON.stringify({ name: email.split("@")[0], email, password: PASSWORD }),
	});
	expect(res.status).toBe(200);
	const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
	const userId = ((await res.json()) as { user: { id: string } }).user.id;
	const orgs = (await (await SELF.fetch(`${BASE}/api/auth/organization/list`, { headers: { Cookie: cookie } })).json()) as { id: string }[];
	expect(orgs.length).toBeGreaterThan(0);
	return { email, cookie, userId, personalOrgId: orgs[0]!.id };
}

/** An app registered for this server, as Claude's would be after its client metadata is fetched. */
export async function registerApp(): Promise<string> {
	const clientId = `client-${crypto.randomUUID()}`;
	await env.DB.prepare(
		`INSERT INTO oauthClient (id, clientId, redirectUris, tokenEndpointAuthMethod, grantTypes, responseTypes, scopes, requirePKCE, name, createdAt, updatedAt)
		 VALUES (?, ?, ?, 'none', '["authorization_code","refresh_token"]', '["code"]', '["openid","offline_access"]', 1, 'Test app', ?, ?)`,
	).bind(crypto.randomUUID(), clientId, JSON.stringify([REDIRECT]), Date.now(), Date.now()).run();
	await env.DB.prepare("INSERT OR IGNORE INTO oauthClientResource (id, clientId, resourceId, createdAt) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), clientId, `${BASE}/mcp`, Date.now()).run();
	return clientId;
}

/** Asks the browser to switch the session's active company. Better Auth must refuse a company the person isn't in. */
export const setActive = (cookie: string, organizationId: string) => SELF.fetch(`${BASE}/api/auth/organization/set-active`, post(cookie, { organizationId }));

/** Starts the authorization and returns what the company page would receive. */
export async function authorize(cookie: string, clientId: string) {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer);
	const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	const url = new URL(`${BASE}/api/auth/oauth2/authorize`);
	url.search = new URLSearchParams({
		client_id: clientId, response_type: "code", redirect_uri: REDIRECT, scope: "openid offline_access", state: "s1",
		code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp`,
	}).toString();
	const first = await SELF.fetch(url, { redirect: "manual", headers: { Cookie: cookie } });
	expect(first.status).toBe(302);
	const next = new URL(first.headers.get("location")!, BASE);
	expect(next.pathname).toBe("/select-company");
	return { query: oauthQuery(next), verifier };
}

/** What the company page does after the person picked one. Returns the raw response so a test can see a refusal. */
export const continueFlow = (cookie: string, query: string) => SELF.fetch(`${BASE}/api/auth/oauth2/continue`, post(cookie, { postLogin: true, oauth_query: query }));

/** Follows a successful continue to a token, or returns null if no authorization code was ever issued. */
export async function tokenFrom(cookie: string, clientId: string, verifier: string, cont: Response): Promise<string | null> {
	if (cont.status !== 200) return null;
	const body = (await cont.json()) as { url?: string };
	if (!body.url) return null;
	let codeUrl = new URL(body.url, BASE);
	if (codeUrl.pathname === "/consent") {
		const consent = await SELF.fetch(`${BASE}/api/auth/oauth2/consent`, post(cookie, { accept: true, oauth_query: oauthQuery(codeUrl) }));
		if (consent.status !== 200) return null;
		codeUrl = new URL(((await consent.json()) as { url: string }).url, BASE);
	}
	const code = codeUrl.searchParams.get("code");
	if (!code) return null;
	const res = await SELF.fetch(`${BASE}/api/auth/oauth2/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
	});
	const tokens = (await res.json()) as { access_token?: string };
	return res.status === 200 ? (tokens.access_token ?? null) : null;
}

/** The whole happy path for a person who belongs to `orgId`: choose it and get a token that speaks for it. */
export async function connectTo(person: Person, clientId: string, orgId: string): Promise<string> {
	const { query, verifier } = await authorize(person.cookie, clientId);
	expect((await setActive(person.cookie, orgId)).status).toBe(200);
	const token = await tokenFrom(person.cookie, clientId, verifier, await continueFlow(person.cookie, query));
	expect(token, "expected a token").toBeTruthy();
	return token!;
}

/** The company named inside a token (the `org_id` claim Better Auth copied from the person's choice). */
export const orgOf = (token: string): string => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org_id;

export type McpReply = { status: number; text: string; result?: any; error?: any };

/** One JSON-RPC request to /mcp with a bearer token, plus any extra headers or query (a test can try to smuggle a company in). */
export async function callMcp(token: string, method: string, params: Record<string, unknown> = {}, extra: { headers?: Record<string, string>; query?: string } = {}): Promise<McpReply> {
	const res = await SELF.fetch(`${BASE}/mcp${extra.query ? `?${extra.query}` : ""}`, {
		method: "POST",
		// The MCP handler checks the Host header on workers.dev addresses; a real request always has one.
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, Host: new URL(BASE).host, ...extra.headers },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const text = await res.text();
	const data = text.split("\n").find((l) => l.startsWith("data: "));
	let parsed: any;
	try {
		parsed = JSON.parse(data ? data.slice(6) : text);
	} catch {
		parsed = undefined;
	}
	return { status: res.status, text, result: parsed?.result, error: parsed?.error };
}

export const callTool = (token: string, name: string, args: Record<string, unknown> = {}, extra?: Parameters<typeof callMcp>[3]) => callMcp(token, "tools/call", { name, arguments: args }, extra);
