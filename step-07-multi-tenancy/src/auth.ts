import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { APIError } from "better-auth/api";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { getMemberRole } from "./membership";

// What Better Auth needs from the Worker's bindings. Kept as a small type (not the full
// Env) so `npx auth generate`, which runs in Node, can build the same config with a stub.
export type AuthEnv = {
	DB: D1Database;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
};

// The personal-company hook needs the finished `auth` object, which is the thing being
// built. This is the one call it makes, typed by hand so TypeScript doesn't loop.
type CompanyApi = {
	$context: Promise<{
		adapter: { findOne(args: { model: string; where: { field: string; value: string }[] }): Promise<Record<string, any> | null> };
	}>;
	api: { createOrganization(args: { body: { name: string; slug: string; userId: string } }): Promise<{ id: string } | null> };
};

export function createAuth(env: AuthEnv) {
	// The one address of the MCP endpoint. Issued tokens are bound to it (audience).
	const resource = `${env.BETTER_AUTH_URL}/mcp`;

	const auth = betterAuth({
		// Better Auth builds links and the OAuth issuer from this. basePath stays the
		// default, so its endpoints live under /api/auth.
		baseURL: env.BETTER_AUTH_URL,
		secret: env.BETTER_AUTH_SECRET,
		// A D1 binding is accepted directly: users, sessions, OAuth clients, companies.
		database: env.DB,
		// Where browsers may call Better Auth from: only this Worker's own address.
		trustedOrigins: [env.BETTER_AUTH_URL],
		// Slow down password guessing and sign-up spam. The counters live in D1 (the default,
		// in-memory, would be per Worker copy and so useless here). Better Auth already applies
		// stricter built-in limits to sign-in and sign-up on top of this general one.
		rateLimit: { enabled: true, storage: "database", window: 60, max: 100 },
		// Sign in with email and password. Simple to build and the same in Claude and ChatGPT.
		emailAndPassword: { enabled: true, minPasswordLength: 10 },
		// jwt() issues the signed access tokens that /mcp verifies. Its own /token route is
		// switched off: the OAuth server's /oauth2/token is the one that hands tokens out.
		disabledPaths: ["/token"],
		plugins: [
			jwt({ disableSettingJwtHeader: true }),
			// mcp() IS the OAuth server (do not add oauthProvider() as well). It serves the
			// discovery metadata MCP clients look for, and binds every token to `resource`.
			mcp({
				loginPage: "/login", // where an unsigned-in user is sent to sign in
				consentPage: "/consent", // where a signed-in user approves a new app
				resource,
				// CHOOSING A COMPANY. After sign-in and before consent, the person is sent to
				// /select-company. Whatever they choose becomes the consent's "reference", which
				// Better Auth stores and copies into every token it issues for this connection.
				// A person in two companies who connects twice can pick a different company each time.
				postLogin: {
					page: "/select-company",
					// Always ask on the first pass. When they come back from the page, only let the
					// flow continue if the company on the session is one they really belong to
					// (the browser decides to send "continue", so it proves nothing by itself).
					shouldRedirect: async ({ session, isContinuation }) => {
						if (!isContinuation) return true;
						const orgId = session.activeOrganizationId;
						return typeof orgId !== "string" || (await getMemberRole(env.DB, session.userId, orgId)) === null;
					},
					consentReferenceId: async ({ session }) => {
						const orgId = session.activeOrganizationId;
						if (typeof orgId !== "string" || (await getMemberRole(env.DB, session.userId, orgId)) === null) {
							throw new APIError("FORBIDDEN", { message: "Choose one of your companies to continue." });
						}
						return orgId;
					},
				},
				// Put the chosen company into the signed access token as `org_id`. /mcp reads it from
				// there, so a tool can never be told a different company by its arguments.
				customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
			}),
			// Client ID Metadata Documents: the app's client_id is an https URL that hosts its
			// own metadata, so nothing is registered ahead of time. Claude uses this.
			// Dynamic Client Registration (the fallback some clients still use) is NOT enabled:
			// Better Auth leaves it off unless you set allowDynamicClientRegistration.
			cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
			// Companies (tenants) and roles. The person who creates a company is its "admin";
			// everyone else who joins is a "member".
			organization({ creatorRole: "admin" }),
		],
		databaseHooks: {
			session: {
				create: {
					// Runs at every sign-in. Finds the user's company, or creates a personal one on
					// the first sign-in, and makes it the session's active company.
					before: async (session) => {
						const api = auth as unknown as CompanyApi;
						const existing = await (await api.$context).adapter.findOne({
							model: "member",
							where: [{ field: "userId", value: session.userId }],
						});
						if (existing) return { data: { ...session, activeOrganizationId: existing.organizationId } };
						// Named after the person, so a picker that lists several companies shows who is who.
						const person = await (await api.$context).adapter.findOne({ model: "user", where: [{ field: "id", value: session.userId }] });
						const label = typeof person?.name === "string" && person.name.trim() ? person.name.trim().slice(0, 60) : "Personal";
						const company = await api.api.createOrganization({
							body: { name: `${label}'s company`, slug: `personal-${session.userId.toLowerCase()}`, userId: session.userId },
						});
						return { data: { ...session, activeOrganizationId: company?.id } };
					},
				},
			},
		},
	});
	return auth;
}

export type Auth = ReturnType<typeof createAuth>;
