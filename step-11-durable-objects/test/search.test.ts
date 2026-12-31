import { describe, expect, it } from "vitest";
import { bindingEmbedder, checkVectors, DIMENSIONS, testEmbedder } from "../src/embed";
import { documentId, DocumentError, splitRules } from "../src/passages";
import { evaluate, summarize, type Policies, type QuestionSet } from "../evals/evaluate";
import questions from "../evals/retrieval.json";

const files = import.meta.glob("../data/policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const policies: Policies = {};
for (const [path, text] of Object.entries(files)) {
	const [company, file] = path.split("/").slice(-2) as [string, string];
	(policies[company] ??= {})[file.replace(/\.md$/, "")] = text;
}

describe("splitting a policy into rules", () => {
	it("makes one passage per numbered rule, with its line, and joins indented continuation lines", () => {
		expect(splitRules("# T\n\n1. First rule.\n   continued.\n2) Second.\n\nNot a rule.\n")).toEqual([
			{ line: 3, content: "1. First rule. continued." },
			{ line: 5, content: "2) Second." },
		]);
	});

	it("refuses documents with no rules or that are too large, with a message the person can act on", () => {
		expect(() => splitRules("just prose")).toThrow(DocumentError);
		expect(() => splitRules("x".repeat(40_001))).toThrow(/too large/);
		expect(() => splitRules(Array.from({ length: 101 }, (_, i) => `${i + 1}. rule`).join("\n"))).toThrow(/limit is 100/);
		expect(() => splitRules(`1. ${"x".repeat(2001)}`)).toThrow(/longer than/);
		expect(documentId("Returns & Refunds!")).toBe("returns-refunds");
		expect(() => documentId("!!!")).toThrow(DocumentError);
	});
});

describe("embeddings", () => {
	it("fails loudly unless every vector has 1,024 numbers, one per text", async () => {
		const good = new Array<number>(DIMENSIONS).fill(0.1);
		expect(checkVectors([good], 1)).toHaveLength(1);
		expect(() => checkVectors([good.slice(1)], 1)).toThrow(/not 1024 numbers/);
		expect(() => checkVectors([good], 2)).toThrow(/1 vectors for 2 texts/);
		expect(() => checkVectors(undefined, 1)).toThrow(/no vectors/);
		await expect(bindingEmbedder({ run: async () => ({ data: [[1, 2, 3]] }) }).embed(["hello"])).rejects.toThrow(/not 1024/);
	});

	it("sends the model batches of texts and keeps their order", async () => {
		const sizes: number[] = [];
		const ai = { run: async (_model: string, input: { text: string[] }) => (sizes.push(input.text.length), { data: input.text.map((t) => [Number(t), ...new Array<number>(DIMENSIONS - 1).fill(0)]) }) };
		const vectors = await bindingEmbedder(ai).embed(Array.from({ length: 30 }, (_, i) => String(i)));
		expect(sizes).toEqual([25, 5]);
		expect(vectors.map((v) => v[0])).toEqual(Array.from({ length: 30 }, (_, i) => i));
	});

	it("gives the same numbers for the same text with the test embedder", async () => {
		const [a, b] = await testEmbedder.embed(["returns of opened items", "returns of opened items"]);
		expect(a).toEqual(b);
		expect(a).toHaveLength(DIMENSIONS);
	});
});

describe("the retrieval question set", () => {
	it("has six questions per company, five answerable and one off topic", () => {
		for (const list of Object.values(questions as QuestionSet)) {
			expect(list).toHaveLength(6);
			expect(list.filter((q) => q.expect === "abstain")).toHaveLength(1);
		}
	});

	it("finds every expected rule in the top three and abstains on the off-topic ones (test embedder)", async () => {
		const outcomes = await evaluate(questions as QuestionSet, policies, testEmbedder);
		expect(outcomes.filter((o) => !o.ok)).toEqual([]);
		expect(summarize(outcomes)).toEqual({ found: 10, answerable: 10, abstained: 2, offTopic: 2, passed: true });
	});
});
