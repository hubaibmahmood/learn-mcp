import type { Embedder } from "../src/embed.ts";
import { passageText, splitRules, titleOf } from "../src/passages.ts";

// Measures retrieval on the fixed question set. It ranks each company's rules by cosine similarity in memory, which is
// exactly the order pgvector's <=> gives without an index, so it needs no database.

export type Question = { question: string; expect: "abstain" | { document: string; line: number } };
/** company -> questions, and company -> { document id -> file text } */
export type QuestionSet = Record<string, Question[]>;
export type Policies = Record<string, Record<string, string>>;

export type Outcome = { company: string; question: string; expected: string; top: string; topScore: number; expectedScore: number | null; ok: boolean; abstention: boolean };

const cosine = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));

export async function evaluate(questions: QuestionSet, policies: Policies, embedder: Embedder): Promise<Outcome[]> {
	const outcomes: Outcome[] = [];
	for (const [company, list] of Object.entries(questions)) {
		const rules = Object.entries(policies[company] ?? {}).flatMap(([document, text]) => {
			const title = titleOf(text, document);
			return splitRules(text).map((p) => ({ document, line: p.line, text: passageText(title, p) }));
		});
		if (rules.length === 0) throw new Error(`no policies for company ${company}`);
		const vectors = await embedder.embed(rules.map((r) => r.text));
		const asked = await embedder.embed(list.map((q) => q.question));
		list.forEach((q, i) => {
			const ranked = rules.map((r, j) => ({ ...r, score: cosine(asked[i]!, vectors[j]!) })).sort((a, b) => b.score - a.score);
			const returned = ranked.slice(0, 3).filter((r) => r.score >= embedder.threshold);
			const expect = q.expect;
			const wanted = expect === "abstain" ? null : ranked.find((r) => r.document === expect.document && r.line === expect.line);
			if (expect !== "abstain" && !wanted) throw new Error(`${company}: no rule at ${expect.document} line ${expect.line}`);
			outcomes.push({
				company,
				question: q.question,
				expected: expect === "abstain" ? "abstain" : `${expect.document}:${expect.line}`,
				top: ranked[0] ? `${ranked[0].document}:${ranked[0].line}` : "-",
				topScore: ranked[0]?.score ?? 0,
				expectedScore: wanted?.score ?? null,
				abstention: expect === "abstain",
				ok: expect === "abstain" ? returned.length === 0 : returned.some((r) => r.document === expect.document && r.line === expect.line),
			});
		});
	}
	return outcomes;
}

export function summarize(outcomes: Outcome[]) {
	const answerable = outcomes.filter((o) => !o.abstention);
	const off = outcomes.filter((o) => o.abstention);
	const found = answerable.filter((o) => o.ok).length;
	const abstained = off.filter((o) => o.ok).length;
	// The pass mark: every answerable question found in the top three, and every off-topic one abstained.
	return { found, answerable: answerable.length, abstained, offTopic: off.length, passed: found === answerable.length && abstained === off.length };
}
