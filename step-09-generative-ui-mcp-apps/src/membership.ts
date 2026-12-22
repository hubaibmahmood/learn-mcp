// The company roles Better Auth's organization plugin stores in the `member` table.
export type Role = "admin" | "member";

// Looks up a person's CURRENT role in a company, straight from the database (D1), every
// time it is called. Nothing is cached, so removing or demoting someone takes effect on
// their very next request, even though their token is still valid for up to an hour.
// Returns null when they are not a member (any more).
export async function getMemberRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
	const row = await db
		.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
		.bind(userId, orgId)
		.first<{ role: string }>();
	// A role we don't know is treated like no role: least privilege.
	return row?.role === "admin" || row?.role === "member" ? row.role : null;
}
