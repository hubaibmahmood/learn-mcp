import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// The fetch Better Auth uses to download a client's Client ID Metadata Document (CIMD).
// The client_id is a URL the CLIENT chose, so this is a fetch to an address an outsider
// controls (an SSRF risk). Better Auth demands a transport that: uses https only, refuses
// special-use addresses, and never follows redirects. This is the Workers version.
//
// HONEST LIMIT: on Node you can resolve DNS yourself and pin the address. A Worker can't:
// Cloudflare resolves the name inside fetch(). So we screen the hostname text here, and
// rely on Cloudflare's network, which doesn't connect Workers to private or loopback
// ranges. Step 04's security-review prompt revisits this.

const MAX_BYTES = 64 * 1024; // a metadata document is tiny; refuse anything bigger
const TIMEOUT_MS = 5000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function isBlockedHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
	// IP literals (IPv4 or IPv6) are refused outright: real clients publish on a domain name.
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[")) return true;
	return !host.includes(".");
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	// `new URL` has already turned tricks like https://2130706433/ or https://0x7f.1/ into
	// 127.0.0.1, so the host check below sees the real address. Only the default https port.
	if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || isBlockedHost(url.hostname)) {
		throw new Error("Client metadata must be fetched from a public https address");
	}
	const response = await fetch(url, {
		...init,
		// "manual" stops fetch from following a redirect on its own.
		redirect: "manual",
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	// A client that answers with a redirect is refused (a redirect is how a public address gets
	// turned into an internal one). 304 Not Modified is NOT a redirect: Better Auth sends
	// If-None-Match to revalidate its cached copy and needs the 304 back.
	if (REDIRECTS.has(response.status)) throw new Error("Client metadata address answered with a redirect, which is refused");
	if (response.status === 304 || response.status === 204 || !response.body) return response;

	// Read at most MAX_BYTES, so a hostile server can't make us buffer a huge body.
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BYTES) {
			await reader.cancel();
			throw new Error("Client metadata document is too large");
		}
		chunks.push(value);
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};
