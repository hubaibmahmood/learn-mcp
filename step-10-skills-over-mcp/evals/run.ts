import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { restEmbedder, testEmbedder } from "../src/embed.ts";
import { evaluate, summarize, type Policies, type QuestionSet } from "./evaluate.ts";

// `npm run eval:retrieval` measures the real model (needs WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.env).
// With EMBEDDINGS=test it uses the test embedder and needs nothing, which is what CI does. Exits 1 below the pass mark.
const path = (name: string) => fileURLToPath(new URL(name, import.meta.url).href);

const test = process.env.EMBEDDINGS === "test";
const account = process.env.WORKERS_AI_ACCOUNT_ID;
const token = process.env.WORKERS_AI_API_TOKEN;
if (!test && (!account || !token)) {
	console.error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.env, or run with EMBEDDINGS=test.");
	process.exit(1);
}
const embedder = test ? testEmbedder : restEmbedder(account!, token!);

const questions = JSON.parse(await readFile(path("./retrieval.json"), "utf8")) as QuestionSet;
const policies: Policies = {};
for (const company of Object.keys(questions)) {
	policies[company] = {};
	for (const file of (await readdir(path(`../data/policies/${company}/`))).filter((f) => f.endsWith(".md"))) {
		policies[company]![file.replace(/\.md$/, "")] = await readFile(path(`../data/policies/${company}/${file}`), "utf8");
	}
}

const outcomes = await evaluate(questions, policies, embedder);
for (const o of outcomes) {
	console.log(`${o.ok ? "ok  " : "FAIL"} ${o.company.padEnd(7)} expected ${o.expected.padEnd(16)} top ${o.top.padEnd(16)} ${o.topScore.toFixed(3)}${o.expectedScore === null ? "" : ` (expected rule ${o.expectedScore.toFixed(3)})`}  ${o.question}`);
}
const s = summarize(outcomes);
console.log(`\n${embedder.model}, threshold ${embedder.threshold}: found in the top three ${s.found}/${s.answerable}, abstained when it should ${s.abstained}/${s.offTopic}.`);
// To tune the threshold: it has to sit above every off-topic score and below every expected rule's score.
const lowest = Math.min(...outcomes.filter((o) => o.expectedScore !== null).map((o) => o.expectedScore!));
const highest = Math.max(...outcomes.filter((o) => o.abstention).map((o) => o.topScore));
console.log(`Lowest score of an expected rule: ${lowest.toFixed(3)}. Highest score on an off-topic question: ${highest.toFixed(3)}.`);
if (!s.passed) process.exit(1);
