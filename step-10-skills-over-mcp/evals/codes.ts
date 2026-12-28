import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { restEmbedder, testEmbedder, words } from "../src/embed.ts";

// `npm run eval:codes`: does search by WORDS find product codes better than search by MEANING? It compares meaning, words
// and both together (hybrid, by reciprocal rank fusion: each list gives a product 1 / (60 + its rank)) on three questions
// that name a code, over a small catalogue of look-alike products. Nothing is read from or written to a database.
// It only reports: hybrid search is added to the server only if it beats meaning alone here.
type Product = { code: string; name: string; description: string };

const test = process.env.EMBEDDINGS === "test";
const account = process.env.WORKERS_AI_ACCOUNT_ID;
const token = process.env.WORKERS_AI_API_TOKEN;
if (!test && (!account || !token)) {
	console.error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.env, or run with EMBEDDINGS=test.");
	process.exit(1);
}
const embedder = test ? testEmbedder : restEmbedder(account!, token!);

const { products, questions } = JSON.parse(await readFile(fileURLToPath(new URL("./codes.json", import.meta.url).href), "utf8")) as {
	products: Product[];
	questions: { question: string; expect: string }[];
};
const texts = products.map((p) => `${p.name}: ${p.description}`);
const vectors = await embedder.embed(texts);
const asked = await embedder.embed(questions.map((q) => q.question));
const cosine = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));

const byWords = texts.map((t) => new Set(words(t)));
// A word that few products have says more than one they all have.
const weight = (word: string) => Math.log(1 + products.length / (1 + byWords.filter((set) => set.has(word)).length));
const ranked = (scores: number[], keep: (score: number) => boolean) =>
	scores.map((score, i) => ({ i, score })).filter((r) => keep(r.score)).sort((a, b) => b.score - a.score);
// The place of the expected product, counting a tie against it: 1 means it alone came first.
const place = (list: { i: number; score: number }[], wanted: number) => {
	const hit = list.find((r) => r.i === wanted);
	return hit ? list.filter((r) => r.score >= hit.score).length : null;
};

const first = { meaning: 0, words: 0, hybrid: 0 };
for (const [n, q] of questions.entries()) {
	const wanted = products.findIndex((p) => p.code === q.expect);
	const meaning = ranked(vectors.map((v) => cosine(asked[n]!, v)), () => true);
	const query = [...new Set(words(q.question))];
	const word = ranked(byWords.map((set) => query.filter((w) => set.has(w)).reduce((sum, w) => sum + weight(w), 0)), (s) => s > 0);
	const fused = products.map((_, i) => [meaning, word].reduce((sum, list) => {
		const at = place(list, i);
		return at === null ? sum : sum + 1 / (60 + at);
	}, 0));
	const places = { meaning: place(meaning, wanted), words: place(word, wanted), hybrid: place(ranked(fused, () => true), wanted) };
	for (const key of ["meaning", "words", "hybrid"] as const) if (places[key] === 1) first[key]++;
	console.log(`${q.expect.padEnd(8)} meaning #${places.meaning} (top ${products[meaning[0]!.i]!.code})  words #${places.words ?? "-"}  hybrid #${places.hybrid}  ${q.question}`);
}
console.log(`\n${embedder.model}: the right product came first ${first.meaning}/${questions.length} by meaning, ${first.words}/${questions.length} by words, ${first.hybrid}/${questions.length} with both.`);
