-- Step 8: HNSW indexes for the searches by meaning. At this size (a few dozen rules per company) Postgres does not need
-- them: it finds the company's rows with the primary key and compares each one, which is exact. They start to matter
-- when one database holds many thousands of passages. HNSW is APPROXIMATE: it can miss a true nearest neighbour, so
-- run `npm run eval:retrieval` again after the data grows. The operator class must match the query's operator:
-- vector_cosine_ops for <=>.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw ON sales.policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw ON sales.products USING hnsw (description_embedding vector_cosine_ops);
