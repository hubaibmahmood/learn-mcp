# Step 08 notes: Search by meaning with pgvector

Live server: https://learn-mcp-step-08.hubaib.workers.dev/mcp

Defence video: https://youtu.be/YZRbAX8TomA

## What I built and how to run it

The step 7 multi-tenant sales server can now search by meaning:

- `search_sales_policy` returns up to three policy rules with document, line and similarity, or abstains.
- `find_products` finds products from a description of what they are for, or from part of a name.
- `add_policy_document` (admins only) splits a document into one passage per rule and replaces the previous version.

Policies and passages live in Neon with pgvector, under forced row-level security. Texts are turned into embeddings
by `bge-m3` on Workers AI (1,024 numbers). Sample policies are in `data/policies/` (Harbor and Summit).

Run from inside `step-08-semantic-search-pgvector/`:

1. `npm install`
2. Put the owner connection strings and `WORKERS_AI_ACCOUNT_ID` / `WORKERS_AI_API_TOKEN` in `.db.env` (git-ignored).
3. `npm run db:migrate-all`
4. For each company (id from `whoami`): `npm run db:seed -- <company id>`. A dedicated company needs its row in
   `control.tenants`, and `MIGRATE_DATABASE_URL` pointed at its own database for the seed.
5. `npm run embed -- harbor=<company id> summit=<company id>`
6. `npx cf deploy`

Checks: `npm run typecheck`, `npm test`, `npm run eval:retrieval`, `npm run eval:codes`.

## Retrieval results

`evals/retrieval.json` (12 questions, 6 per company), run with `bge-m3`:

- Found in the top three: 10/10
- Abstained when it should: 2/2
- Threshold: 0.5 (highest score on an off-topic question 0.433, lowest score of an expected rule 0.661)

CI (`.github/workflows/step-08.yml`) runs the tests and the question set with a test embedder, which needs no network.
The test embedder only proves the wiring. It says nothing about how good `bge-m3` is.

Product codes (3 questions, 10 look-alike products, `evals/codes.json`): meaning 3/3, words 3/3, both together 3/3.

## Index and cost

- `EXPLAIN` on a local test database: with 14 rules, and with 2,000 rules in a table of 20,000, the search used the
  primary key and compared every row (exact). With 18,000 rules in one company it used the HNSW index.
  `db/explain.sql` shows the plan on Neon.
- HNSW is approximate, so the question set should be run again as the data grows. A search also turns on pgvector's
  iterative scan, so a small company in a large table still gets its results.
- Per 1,000 passages: about 13 MB of storage (about 8 MB of it the index), and about 25,000 tokens of Workers AI
  (about $0.0003 at list price, inside the free daily allowance).

## Tenant isolation

Both new tables have `org_id` in every key and forced row-level security with `USING` and `WITH CHECK`. No search tool
takes a company as input: it comes from the signed-in token. `test/tenancy/search.test.ts` shows that one company's
search never returns another company's rule, even when that rule is worded closer to the question.

## My decisions

- Kept the threshold at 0.5: it sits between the off-topic scores and the scores of the right rules.
- Did not add hybrid search: meaning search already put all three product-code questions first.
- `find_products` also matches part of a product name, because embeddings can miss exact names.
- A company with no policies now hears "no policies have been added yet" instead of "the policies don't cover this".
  I saw the second message while my company was still empty, and it hid the real problem.
- Which company is dedicated is set by hand in `control.tenants`. No tool can change it.


## Reflection

- What I learned: How is embeding being done and then used in giving reponse to the user. 

- What was hard, and how I got past it: It was hard to follow how one search travels through the code, especially how forTenant takes my queries and runs them later. I traced it line by line until I saw that it connects, sets my company, runs my queries and then commits

- What I will learn next on my own: I will learn how to split long documents into passages when they aren't written as numbered rules.
