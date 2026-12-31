import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { getAuth } from "./auth-instance";
import { lookupPlacement } from "./for-tenant";
import { getMemberRole } from "./membership";
import { mcpHandler } from "./mcp";
import { acceptInvitation, acceptInvitationPage, consentPage, loginPage, selectCompanyPage } from "./pages";
import { resolveTenant } from "./tenant";

// The runtime creates Durable Objects from classes the Worker's entry module exports.
export { UserState } from "./user-state";

// A JSON-RPC error body, the same shape requireMcpAuth uses for its 401.
function jsonRpcError(status: number, message: string): Response {
	return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

export default {
	async fetch(request: Request, workerEnv: Env): Promise<Response> {
		const { pathname } = new URL(request.url);

		if (pathname === "/mcp") {
			// Only a request with a valid access token, issued for THIS server, gets through.
			// Otherwise the caller gets a 401 whose WWW-Authenticate header points the client
			// to the discovery metadata, which starts the sign-in.
			const resource = `${workerEnv.BETTER_AUTH_URL}/mcp`;
			const protectedMcp = requireMcpAuth(
				getAuth(),
				async (req, claims) => {
					// The verified token says WHO (sub) and WHICH COMPANY (org_id, chosen when the app connected). Neither can be
					// changed by a tool argument. The ROLE is not in the token: resolveTenant looks it up now, so a removal or
					// demotion takes effect on the next request even though the token is still valid. It also looks up where the company's data lives (its tier and database).
					const resolved = await resolveTenant(
						{ getRole: (userId, orgId) => getMemberRole(workerEnv.DB, userId, orgId), getPlacement: lookupPlacement },
						claims,
						crypto.randomUUID(),
					);
					if (!resolved.ok) return jsonRpcError(resolved.status, resolved.message);
					const tenant = resolved.tenant;
					const authInfo: AuthInfo = {
						// Tools never need the raw token (and must never forward it to another service).
						token: "",
						clientId: typeof claims.azp === "string" ? claims.azp : "",
						scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
						expiresAt: claims.exp,
						resource: new URL(resource),
						extra: { tenant },
					};
					return mcpHandler.fetch(req, { authInfo });
				},
				{ resource },
			);
			return protectedMcp(request);
		}
		// Sign-in, tokens, JWKS and the discovery metadata (/.well-known/oauth-protected-resource,
		// /.well-known/oauth-authorization-server/api/auth) are all served by Better Auth.
		if (pathname.startsWith("/api/auth") || pathname.startsWith("/.well-known/")) return getAuth().handler(request);
		if (pathname === "/login") return loginPage();
		if (pathname === "/consent") return consentPage();
		if (pathname === "/select-company") return selectCompanyPage();
		// An invited person opens the link an admin gave them, signs in, and joins as the invitation says.
		if (pathname === "/accept-invitation") return request.method === "POST" ? acceptInvitation(request, workerEnv.BETTER_AUTH_URL) : acceptInvitationPage();
		return new Response("Not found", { status: 404 });
	},
};
