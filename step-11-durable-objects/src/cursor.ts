// SEALED PAGE CURSORS (book lesson 18.12, rule 4).
//
// A list tool returns one page and a cursor that says where the page ended. A cursor that is only "date + id" works for
// anyone who holds it. A SEALED cursor also records WHO it was made for (the company and the person) and WHICH tool made
// it, and carries a signature that only this server can make. So:
//   * a cursor from another company, or from another person in the same company, is refused;
//   * a cursor from another tool is refused;
//   * a cursor that was edited, made up, or made by an older version of this server is refused;
//   * a cursor older than an hour is refused (the person starts again from page one).
// Every refusal looks the same to the caller, so a refusal tells them nothing about why.
//
// The signature is an HMAC-SHA256 under a key derived from BETTER_AUTH_SECRET for this one purpose only, so the cursor
// key is never the secret itself, and a token or cookie can never be mistaken for a cursor.

const TTL_MS = 60 * 60 * 1000;
const enc = new TextEncoder();
const dec = new TextDecoder();

export type CursorOwner = { orgId: string; userId: string };

const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromBase64Url(text: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
	try {
		const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
		return Uint8Array.from(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)), (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

async function cursorKey(secret: string): Promise<CryptoKey> {
	if (!secret) throw new Error("cursor signing needs a secret");
	const root = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const derived = await crypto.subtle.sign("HMAC", root, enc.encode("learn-mcp page cursor key v1"));
	return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Seals `position` (whatever the tool needs to continue) for one company, one person and one tool. */
export async function sealCursor(secret: string, owner: CursorOwner, tool: string, position: unknown, now = Date.now()): Promise<string> {
	const payload = enc.encode(JSON.stringify({ v: 1, t: tool, o: owner.orgId, u: owner.userId, x: now + TTL_MS, p: position }));
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await cursorKey(secret), payload));
	return `${toBase64Url(payload)}.${toBase64Url(mac)}`;
}

/** The position inside a cursor made for exactly this company, person and tool, or null for anything else. Never throws on bad input. */
export async function openCursor(secret: string, owner: CursorOwner, tool: string, cursor: string, now = Date.now()): Promise<unknown | null> {
	const [body, signature, ...rest] = cursor.split(".");
	if (body === undefined || signature === undefined || rest.length > 0) return null;
	const payload = fromBase64Url(body);
	const mac = fromBase64Url(signature);
	if (!payload || !mac || mac.length !== 32) return null;
	// verify() compares in constant time. The signature is checked BEFORE the payload is read.
	if (!(await crypto.subtle.verify("HMAC", await cursorKey(secret), mac, payload))) return null;
	try {
		const parsed = JSON.parse(dec.decode(payload)) as { v?: unknown; t?: unknown; o?: unknown; u?: unknown; x?: unknown; p?: unknown };
		if (parsed.v !== 1 || parsed.t !== tool || parsed.o !== owner.orgId || parsed.u !== owner.userId) return null;
		if (typeof parsed.x !== "number" || parsed.x < now) return null;
		return parsed.p ?? null;
	} catch {
		return null;
	}
}
