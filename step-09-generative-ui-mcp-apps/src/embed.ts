// Turns text into embeddings: lists of 1,024 numbers that stand for its meaning. No "cloudflare:workers" import here,
// so the loading script (db/embed.ts) and the question-set check (evals/) can use the same code from Node.
//
// ONE MODEL FOR BOTH SIDES: a question can only be compared with passages embedded by the SAME model. Each model maps
// meaning onto its own set of numbers, so distances between two models' vectors are noise. That is why every stored row
// records the model that made it, and a search reads only rows from the model in use.

export const DIMENSIONS = 1024;
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon-v1";
const BATCH = 25;

export type Embedder = {
	model: string;
	/** A passage scoring below this similarity is not an answer. Tuned per model with the question set (evals/). */
	threshold: number;
	/** The same for product descriptions, which are shorter than rules. */
	productThreshold: number;
	embed(texts: string[]): Promise<number[][]>;
};

/** Fails loudly unless there is exactly one vector of 1,024 numbers for every text. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
	if (!Array.isArray(vectors) || vectors.length !== expected) {
		throw new Error(`the embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expected} texts`);
	}
	for (const vector of vectors) {
		if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((n) => Number.isFinite(n))) {
			throw new Error(`the embedding model returned a vector that is not ${DIMENSIONS} numbers (got ${Array.isArray(vector) ? vector.length : typeof vector})`);
		}
	}
	return vectors as number[][];
}

async function inBatches(texts: string[], one: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
	const out: number[][] = [];
	for (let i = 0; i < texts.length; i += BATCH) {
		const batch = texts.slice(i, i + BATCH);
		out.push(...checkVectors(await one(batch), batch.length));
	}
	return out;
}

const realModel = { model: WORKERS_AI_MODEL, threshold: 0.5, productThreshold: 0.45 };

/** The model through the Worker's AI binding. */
export function bindingEmbedder(ai: { run(model: typeof WORKERS_AI_MODEL, input: { text: string[] }): Promise<unknown> }): Embedder {
	return { ...realModel, embed: (texts) => inBatches(texts, async (text) => ((await ai.run(WORKERS_AI_MODEL, { text })) as { data?: unknown }).data) };
}

/** The same model through Cloudflare's REST API, for scripts that run on your computer. */
export function restEmbedder(accountId: string, apiToken: string): Embedder {
	const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${WORKERS_AI_MODEL}`;
	return {
		...realModel,
		embed: (texts) =>
			inBatches(texts, async (text) => {
				const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
				const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] } | null;
				// Only the status and Cloudflare's message: never the request, which carries the token.
				if (!response.ok || !body?.success) throw new Error(`Workers AI failed (${response.status}): ${body?.errors?.[0]?.message ?? "no message"}`);
				return body.result?.data;
			}),
	};
}

// THE TEST EMBEDDER IS NOT A MODEL. It hashes the words of a text into 1,024 slots, with a few synonyms folded together,
// so the same text always gets the same numbers with no network. It can prove the wiring (company, citations,
// threshold, abstaining), but it says nothing about how good the real model is.
const STOP = new Set("a an and are as at be by can do does for from give has have how i if in is it may me my of on or our should that the their there these they this to up us we what when which who will with you your any more than not no only".split(" "));
const SYNONYMS: Record<string, string> = {
	refund: "return", returned: "return", returning: "return", back: "return",
	reduction: "discount", percent: "discount",
	pay: "payment", paid: "payment", paying: "payment", invoice: "payment",
	client: "customer", buyer: "customer",
	opened: "open", unopened: "open",
	screen: "monitor", display: "monitor",
};

export function words(text: string): string[] {
	return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
		.filter((w) => !STOP.has(w))
		.map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
		.map((w) => SYNONYMS[w] ?? w);
}

function hashed(text: string): number[] {
	const vector = new Array<number>(DIMENSIONS).fill(0);
	for (const word of new Set(words(text))) {
		let hash = 2166136261;
		for (const char of word) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
		vector[(hash >>> 0) % DIMENSIONS] = 1;
	}
	const length = Math.hypot(...vector);
	// A text with no usable words still needs a direction: cosine distance is undefined for a zero vector.
	if (length === 0) vector[0] = 1;
	return length === 0 ? vector : vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
	model: TEST_MODEL,
	threshold: 0.2,
	productThreshold: 0.15,
	embed: async (texts) => checkVectors(texts.map(hashed), texts.length),
};

/** pgvector reads a vector written as '[0.1,0.2,...]'. */
export const toVector = (vector: number[]) => `[${vector.join(",")}]`;
