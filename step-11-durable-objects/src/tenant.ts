import { z } from "zod";
import type { Role } from "./membership";

// THE TENANT CONTEXT: who is calling and for which company, resolved ONCE per request.
//
// index.ts builds it after the sign-in check (resolveTenant below) and hands it to the MCP handler; every tool,
// resource and prompt reads it back with getTenant(ctx). There is deliberately no way to pass any of it as a tool
// argument, so a model (or a person typing into one) can't claim another company or another person.
//
//   * orgId and userId come ONLY from the verified token: the user picked the company when they connected, and a token
//     speaks for that one company for its whole life.
//   * role is NOT read from the token: it is looked up in the member table on THIS request. Membership decides which
//     company's data a call may touch; the role decides what the call may do there. A removed member, or an admin who
//     was demoted, is refused or downgraded on the very next call.
//   * tier ("shared" or "dedicated") and databaseBinding say which database the company's data lives in. Tools never
//     branch on them: the router (src/for-tenant.ts) does, and a test fails if a tool file mentions either.
//   * requestId ties the log lines and any background work of this one request together.

export const tierSchema = z.enum(["shared", "dedicated"]);
export type Tier = z.infer<typeof tierSchema>;

export const identitySchema = z.object({ userId: z.string().min(1), orgId: z.string().min(1) });
export const tenantSchema = identitySchema
	.extend({
		role: z.enum(["admin", "member"]),
		tier: tierSchema,
		// The name of the Hyperdrive binding that reaches this company's own database, or null on the shared tier. Only the
		// router (src/for-tenant.ts) reads it; a tool has no reason to.
		databaseBinding: z.string().min(1).nullable(),
		requestId: z.string().min(1),
	})
	// A dedicated company must say which database it lives in, and a shared one has no database of its own.
	.refine((t) => (t.tier === "dedicated") === (t.databaseBinding !== null), { message: "a dedicated tenant needs a database binding and a shared one must not have one" });
export type Tenant = z.infer<typeof tenantSchema>;

// The slice of the SDK's tool context we use (ctx.http.authInfo.extra).
export type ToolContext = { http?: { authInfo?: { extra?: Record<string, unknown> } } };

// Call this first in any handler that needs to know who is calling. If the tenant is missing, the request didn't pass
// through the sign-in check, which is a bug: fail instead of guessing.
export function getTenant(ctx: ToolContext): Tenant {
	const parsed = tenantSchema.safeParse(ctx.http?.authInfo?.extra?.tenant);
	if (!parsed.success) throw new Error("No signed-in tenant on this request");
	return parsed.data;
}

/** What resolveTenant needs from the outside world. Passed in so the rules can be tested without a Worker. */
export type TenantLookups = {
	/** The person's CURRENT role in the company, straight from the database, or null when they are not a member (any more). */
	getRole: (userId: string, orgId: string) => Promise<Role | null>;
	/** Where the company's data lives. A company with no row in control.tenants is shared. Throws when the lookup itself fails. */
	getPlacement: (orgId: string) => Promise<Placement>;
};

/** Which database holds a company's data: the shared one, or the dedicated one reached through `databaseBinding`. */
export type Placement = { tier: "shared"; databaseBinding: null } | { tier: "dedicated"; databaseBinding: string };

export type TenantResolution = { ok: true; tenant: Tenant } | { ok: false; status: 403 | 503; message: string };

/**
 * Turns the verified token's claims into this request's tenant, or says why the request must be refused.
 * Only `sub` and `org_id` are read from the claims; any `role` or `tier` a token might carry is ignored.
 */
export async function resolveTenant(lookups: TenantLookups, claims: { sub?: unknown; org_id?: unknown }, requestId: string): Promise<TenantResolution> {
	const identity = identitySchema.safeParse({ userId: claims.sub, orgId: claims.org_id });
	if (!identity.success) {
		return { ok: false, status: 403, message: "This sign-in has no company. Remove the connector, add it again and choose a company." };
	}
	const role = await lookups.getRole(identity.data.userId, identity.data.orgId);
	if (!role) return { ok: false, status: 403, message: "You are no longer a member of this company." };
	let placement: Placement;
	try {
		placement = await lookups.getPlacement(identity.data.orgId);
	} catch (error) {
		// Fail closed: without knowing where the data lives we can't serve the request.
		console.error("tenant placement lookup failed:", error instanceof Error ? error.name : "unknown error");
		return { ok: false, status: 503, message: "The server could not look up your company's settings right now. Try again in a moment." };
	}
	// The one place a Tenant is built, checked against the same rules getTenant uses.
	const tenant = tenantSchema.safeParse({ ...identity.data, role, ...placement, requestId });
	if (!tenant.success) {
		console.error("tenant placement is inconsistent for a company");
		return { ok: false, status: 503, message: "The server could not look up your company's settings right now. Try again in a moment." };
	}
	return { ok: true, tenant: tenant.data };
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers every later step reuses, so nobody builds a company-scoped name by hand.

// Parts are limited to characters that can't be mistaken for the ":" separator, so no part can fake another company's prefix.
const SAFE_PART = /^(?!\.+$)[A-Za-z0-9._-]+$/; // not made only of dots: "." and ".." mean a parent folder to anything that treats a key as a path

function scoped(orgId: string, parts: string[]): string {
	if (!SAFE_PART.test(orgId)) throw new Error("tenant name: the company id has characters that are not allowed");
	for (const part of parts) {
		if (!SAFE_PART.test(part)) throw new Error("tenant name: every part must be non-empty and use only letters, digits, '.', '_' or '-'");
	}
	return ["org", orgId, ...parts].join(":");
}

/** A Workers KV key (or cache key) for this company: `org:<orgId>:<part>:<part>`. Use it for every key, never a raw string. */
export function tenantKey(ctx: Pick<Tenant, "orgId">, ...parts: string[]): string {
	if (parts.length === 0) throw new Error("tenantKey needs at least one part, such as 'settings'");
	return scoped(ctx.orgId, parts);
}

/** A Durable Object name for this company, or for one thing in it: `org:<orgId>` or `org:<orgId>:<part>`. */
export function tenantObjectName(ctx: Pick<Tenant, "orgId">, ...parts: string[]): string {
	return scoped(ctx.orgId, parts);
}

/** What every queue message, Workflow run, task and event carries, so the handler knows whose work it is and can re-check it. */
export const tenantEnvelopeSchema = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) });
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

/** The envelope for background work started by this request. It holds no role: the handler looks the role up again. */
export function toEnvelope(ctx: Pick<Tenant, "orgId" | "userId" | "requestId">): TenantEnvelope {
	return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
