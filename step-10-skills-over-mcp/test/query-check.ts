// A check of the QUERIES THEMSELVES, not of what row-level security lets through. Row-level security hides the other
// company's rows even from a query that forgets its WHERE org_id, so a data matrix can't see that mistake (the result
// still looks right). These two checks can:
//   * a STATIC check reads the SQL text: every business table a query reads must be filtered by org_id, and nothing
//     but forTenant may open a database connection;
//   * a BYPASS check runs the same query twice, once with row-level security applied and once without, and compares.
// A query that relies on row-level security instead of its own filter gives different answers.

const KEYWORDS = new Set(["WHERE", "ON", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "CROSS", "GROUP", "ORDER", "LIMIT", "HAVING", "UNION", "USING", "AS", "SET", "VALUES", "SELECT"]);

/** Business-table references in one SQL text that are not tied to a company by org_id. Empty means every table is filtered. */
export function unfilteredTables(sql: string): string[] {
	const problems: string[] = [];
	const text = sql.replace(/--[^\n]*/g, " ");
	const refs = [...text.matchAll(/\b(?:FROM|JOIN)\s+((?:sales|staging)\.(\w+))(?:\s+(?:AS\s+)?(\w+))?/gi)];
	if (refs.length === 0) return problems;
	// Somewhere the query must say WHICH company: org_id = $1 (a bind parameter), never a pasted value.
	if (!/\borg_id\s*=\s*\$1\b/.test(text)) problems.push("the query never compares org_id with the company parameter ($1)");
	for (const ref of refs) {
		const table = ref[1]!;
		const name = ref[2]!;
		const alias = ref[3] && !KEYWORDS.has(ref[3].toUpperCase()) ? ref[3] : null;
		const qualified = new RegExp(`\\b${alias ?? name}\\.org_id\\b`);
		// With no alias and a single table, a bare `org_id = ...` is enough.
		const bare = !alias && refs.length === 1 && /(^|[^.\w])org_id\s*=/.test(text);
		if (!qualified.test(text) && !bare) problems.push(`${table}${alias ? ` ${alias}` : ""} is not filtered or joined by org_id`);
	}
	return problems;
}

/** String and template literals in TypeScript source that contain SQL against the business tables. */
export function sqlLiterals(source: string): string[] {
	const out: string[] = [];
	for (const m of source.matchAll(/`((?:[^`\\]|\\[\s\S])*)`|"((?:[^"\\\n]|\\.)*)"/g)) {
		const text = m[1] ?? m[2] ?? "";
		if (/\b(?:FROM|JOIN)\s+(?:sales|staging)\./i.test(text)) out.push(text);
	}
	return out;
}

/** Ways a source file can reach the database without forTenant. */
export function connectionProblems(file: string, source: string): string[] {
	if (file.endsWith("/db.ts") || file.endsWith("/for-tenant.ts")) return [];
	const problems: string[] = [];
	if (/new\s+(?:pg\.)?Client\s*\(/.test(source) || /new\s+(?:pg\.)?Pool\s*\(/.test(source)) problems.push("opens its own database connection");
	if (/\bwithTenantTransaction\b/.test(source)) problems.push("calls withTenantTransaction directly instead of forTenant");
	if (/from\s+["']pg["']/.test(source) && !/import\s+type\s+[^;]*from\s+["']pg["']/.test(source)) problems.push("imports the pg driver (only a type import is allowed outside db.ts)");
	return problems;
}
