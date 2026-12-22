-- Does the policy search use the vector index? Paste into Neon's SQL editor (step-09 branch, database neondb for a
-- shared company, enterprise for a dedicated one) and replace <company id>. It only reads.
--
-- At a few dozen rules, expect the primary key (policy_passages_pkey) and a Sort: every one of the company's rules is
-- compared, which is exact and fast. Expect "Index Scan using policy_passages_embedding_hnsw" only when one company has
-- many thousands of rules.
BEGIN;
SELECT set_config('app.tenant_id', '<company id>', true);
EXPLAIN ANALYZE
SELECT p.document_id, p.line, p.content
FROM sales.policy_passages p
WHERE p.org_id = '<company id>'
ORDER BY p.embedding <=> (SELECT embedding FROM sales.policy_passages LIMIT 1)
LIMIT 3;
ROLLBACK;

-- The pgvector version. The search's iterative scan needs 0.8 or later.
SELECT extversion FROM pg_extension WHERE extname = 'vector';
