// The two searches by meaning. <=> is pgvector's cosine distance (0 = same direction), so similarity is 1 - distance.
// Each one filters by org_id itself; row-level security enforces the same thing underneath.

export const SEARCH_PASSAGES_SQL = `
	SELECT p.document_id, d.title, p.line, p.content, (1 - (p.embedding <=> $2::vector))::float8 AS similarity
	FROM sales.policy_passages p
	JOIN sales.policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
	WHERE p.org_id = $1 AND p.embedding_model = $3
	ORDER BY p.embedding <=> $2::vector
	LIMIT 3`;

export const SEARCH_PRODUCTS_SQL = `
	SELECT name, list_price::float8 AS list_price, description, (1 - (description_embedding <=> $2::vector))::float8 AS similarity
	FROM sales.products
	WHERE org_id = $1 AND description_model = $3
	ORDER BY description_embedding <=> $2::vector
	LIMIT $4`;

// Words beside meaning: an exact part of a product's name, such as a model number, which embeddings often miss.
export const NAMED_PRODUCTS_SQL = `
	SELECT name, list_price::float8 AS list_price, description
	FROM sales.products
	WHERE org_id = $1 AND strpos(lower(name), lower($2::text)) > 0
	ORDER BY name
	LIMIT $3`;

export const OTHER_MODEL_SQL = "SELECT 1 FROM sales.policy_passages WHERE org_id = $1 AND embedding_model <> $2 LIMIT 1";
