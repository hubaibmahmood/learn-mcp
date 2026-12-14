import { z } from "zod";
import type { Role } from "./membership";

// WHO IS CALLING. Built once per request in index.ts, after the sign-in check, and handed
// to tool handlers by the MCP SDK. There is deliberately no way to pass any of this as a
// tool argument: a model (or a person typing into one) can't claim to be someone else.
export type Caller = {
	userId: string; // the verified token's `sub`
	orgId: string; // the company chosen when the app connected: the token's `org_id`
	role: Role; // looked up in the member table on THIS request, not read from the token
};

// The rules for a caller, written once. index.ts applies them where the caller is BUILT (so a bad
// one is refused with a 403 right there); getCaller below is the matching guard where it is USED.
export const identitySchema = z.object({ userId: z.string().min(1), orgId: z.string().min(1) });
export const callerSchema = identitySchema.extend({ role: z.enum(["admin", "member"]) });

// The slice of the SDK's tool context we use (ctx.http.authInfo.extra).
export type ToolContext = { http?: { authInfo?: { extra?: Record<string, unknown> } } };

// Call this first in any tool that needs to know who is calling. If the caller is missing,
// the request didn't pass through the sign-in check, which is a bug: fail instead of guessing.
export function getCaller(ctx: ToolContext): Caller {
	const parsed = callerSchema.safeParse(ctx.http?.authInfo?.extra?.caller);
	if (!parsed.success) throw new Error("No signed-in caller on this request");
	return parsed.data;
}
