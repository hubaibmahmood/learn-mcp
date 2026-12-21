import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { type Auth, createAuth } from "./auth";
import { type Caller, callerSchema, identitySchema } from "./caller";
import { getMemberRole } from "./membership";
import { mcpHandler } from "./mcp";
import { consentPage, loginPage, selectCompanyPage } from "./pages";

// Built once, the first time it is needed (env isn't read until then). It keeps no
// per-request data: users and sessions live in D1.
let auth: Auth | undefined;
const getAuth = () => (auth ??= createAuth(env));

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
					// The verified token says WHO (sub) and WHICH COMPANY (org_id, chosen when the app
					// connected). Neither can be changed by a tool argument.
					const identity = identitySchema.safeParse({ userId: claims.sub, orgId: claims.org_id });
					if (!identity.success) {
						return jsonRpcError(403, "This sign-in has no company. Remove the connector, add it again and choose a company.");
					}
					// The ROLE is not in the token: it is looked up now, so a removal or demotion
					// takes effect on the next request even though the token is still valid.
					const role = await getMemberRole(workerEnv.DB, identity.data.userId, identity.data.orgId);
					if (!role) return jsonRpcError(403, "You are no longer a member of this company.");

					// The one place a Caller is built, checked against the same rules getCaller uses.
					const caller: Caller = callerSchema.parse({ ...identity.data, role });
					const authInfo: AuthInfo = {
						// Tools never need the raw token (and must never forward it to another service).
						token: "",
						clientId: typeof claims.azp === "string" ? claims.azp : "",
						scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
						expiresAt: claims.exp,
						resource: new URL(resource),
						extra: { caller },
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
		return new Response("Not found", { status: 404 });
	},
};
