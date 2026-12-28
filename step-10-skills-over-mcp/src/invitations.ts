import type { CompanyAdapter } from "./auth-instance";

// Invitations. The server sends no email, so an admin gives the invited person a link (see invite_member). An invitation is
// accepted only by a person who is signed in on this server whose account email matches the invited address. Better Auth's
// own accept endpoint is not used: it expects a browser session of the admin's own making, and we want the checks below in one place.

export const INVITE_DAYS = 7;
export const MAX_PENDING = 50;

export type AcceptResult = { ok: true; company: string; role: string } | { ok: false; status: 400 | 403 | 404 | 409 | 410; message: string };

const fail = (status: 400 | 403 | 404 | 409 | 410, message: string): AcceptResult => ({ ok: false, status, message });

export async function acceptInvitationFor(adapter: CompanyAdapter, user: { id: string; email: string }, invitationId: string, now = new Date()): Promise<AcceptResult> {
	if (!/^[A-Za-z0-9_-]{8,128}$/.test(invitationId)) return fail(400, "That invitation link is not valid.");
	const invitation = await adapter.findOne({ model: "invitation", where: [{ field: "id", value: invitationId }] });
	// The same answer for "no such invitation" and "not for you" would hide nothing the link holder knows, but "not found" is the safer wording.
	if (!invitation) return fail(404, "That invitation does not exist.");
	if (invitation.status !== "pending") return fail(410, "That invitation was already used or was cancelled. Ask an admin for a new one.");
	if (new Date(invitation.expiresAt).getTime() < now.getTime()) return fail(410, "That invitation has expired. Ask an admin for a new one.");
	// The match that matters. The server never sends email, so the address on the account is not verified by a mail round trip: see TENANCY.md for the limit.
	if (String(invitation.email).trim().toLowerCase() !== user.email.trim().toLowerCase()) {
		return fail(403, "This invitation is for a different email address. Sign in with the address it was sent to.");
	}
	const existing = await adapter.findOne({ model: "member", where: [{ field: "organizationId", value: invitation.organizationId }, { field: "userId", value: user.id }] });
	if (existing) return fail(409, "You are already a member of that company.");
	const role = invitation.role === "admin" ? "admin" : "member";
	await adapter.create({ model: "member", data: { organizationId: invitation.organizationId, userId: user.id, role, createdAt: now } });
	await adapter.update({ model: "invitation", where: [{ field: "id", value: invitationId }], update: { status: "accepted" } });
	const company = await adapter.findOne({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
	return { ok: true, company: String(company?.name ?? "the company"), role };
}
