// Splits a policy document into ONE passage per numbered rule, each with the line it starts on, so every answer can cite
// exactly one rule. A rule is a line that starts with a number ("3. ..."); indented lines under it belong to it.

export const MAX_DOCUMENT_CHARS = 40_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARS = 2_000;

export type Passage = { line: number; content: string };

/** A problem with the document that the person can fix. */
export class DocumentError extends Error {}

export function splitRules(text: string): Passage[] {
	if (text.length > MAX_DOCUMENT_CHARS) throw new DocumentError(`The document is too large: ${text.length} characters, and the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
	const passages: Passage[] = [];
	let current: Passage | null = null;
	text.split(/\r?\n/).forEach((raw, index) => {
		if (/^\s{0,3}\d{1,3}[.)]\s+\S/.test(raw)) {
			current = { line: index + 1, content: raw.trim() };
			passages.push(current);
		} else if (current && /^\s+\S/.test(raw)) {
			current.content += ` ${raw.trim()}`;
		} else {
			current = null;
		}
	});
	if (passages.length === 0) throw new DocumentError('No rules found. Write each rule on its own line starting with a number, such as "1. New customers get at most 10% off."');
	if (passages.length > MAX_RULES) throw new DocumentError(`The document has ${passages.length} rules, and the limit is ${MAX_RULES}. Split it into smaller documents.`);
	const long = passages.find((p) => p.content.length > MAX_RULE_CHARS);
	if (long) throw new DocumentError(`The rule on line ${long.line} is longer than ${MAX_RULE_CHARS} characters. Split it into shorter rules.`);
	return passages;
}

/** "Discounts & Credit" becomes "discounts-credit". A new document with the same id replaces the old one. */
export function documentId(title: string): string {
	const id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
	if (!id) throw new DocumentError("The title needs at least one letter or digit (a to z, 0 to 9).");
	return id;
}

/** The "# Title" line of a markdown file, or the fallback. */
export const titleOf = (text: string, fallback: string) => /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? fallback;

/** What gets embedded for a rule: the document's title gives a short rule its subject. */
export const passageText = (title: string, passage: Passage) => `${title}: ${passage.content.replace(/^\d{1,3}[.)]\s+/, "")}`;
