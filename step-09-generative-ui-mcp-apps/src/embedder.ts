import { env } from "cloudflare:workers";
import { bindingEmbedder, testEmbedder, type Embedder } from "./embed";

// Which embedder this Worker uses. EMBEDDINGS=test (set by the tests) picks the test
// embedder. Anything else, including the deployed Worker, uses bge-m3 through the AI binding.
export function getEmbedder(): Embedder {
	const vars = env as unknown as { EMBEDDINGS?: string; AI: Parameters<typeof bindingEmbedder>[0] };
	return vars.EMBEDDINGS === "test" ? testEmbedder : bindingEmbedder(vars.AI);
}
