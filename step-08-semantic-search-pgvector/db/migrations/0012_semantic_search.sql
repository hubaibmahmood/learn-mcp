-- Step 8: search by meaning with pgvector. Policy passages and product descriptions are turned into embeddings (lists of
-- 1,024 numbers from the bge-m3 model) and compared with cosine distance (<=>). They live in the same database as the
-- rest of the business data, so the same row-level security keeps every company's search inside its own rows.
--
-- The extension is per database: `npm run db:migrate-all` runs this in the shared database and in each dedicated one.
CREATE EXTENSION IF NOT EXISTS vector;

-- Products get one plain sentence describing them, and that sentence's embedding (filled by `npm run embed`).
-- description_model records which model made the embedding: numbers from different models can't be compared.
ALTER TABLE sales.products
	ADD COLUMN description text CHECK (length(description) BETWEEN 1 AND 500),
	ADD COLUMN description_embedding vector(1024),
	ADD COLUMN description_model text;

-- The sample products' sentences, for every company that already has them. Row-level security is FORCED, so the owner
-- would otherwise see no company at all. It is switched off for this one update and back on in the same transaction.
ALTER TABLE sales.products NO FORCE ROW LEVEL SECURITY;

UPDATE sales.products AS p
SET description = d.description
FROM (VALUES
	('Wireless Mouse', 'A cordless pointing device for moving the cursor and clicking without a cable.'),
	('Mechanical Keyboard', 'A typing keyboard with individual mechanical switches that give firm, clicky key presses.'),
	('USB-C Hub', 'An adapter that turns one USB-C port into several ports for drives, screens and chargers.'),
	('Laptop Stand', 'A raised holder that lifts a notebook computer to eye level and helps it stay cool.'),
	('Laptop 14 inch', 'A portable computer with a 14 inch screen for working away from a desk.'),
	('Desktop Mini PC', 'A very small desktop computer that sits behind a monitor or on a shelf to save space.'),
	('Monitor 24 inch', 'A 24 inch external screen that gives a computer more room to show windows.'),
	('Webcam HD', 'A high definition camera for video calls and online meetings.'),
	('Bluetooth Speaker', 'A wireless loudspeaker for playing music or calls aloud in a room.'),
	('Noise-Cancelling Headphones', 'Over-ear headphones that block out surrounding noise so you can concentrate.'),
	('Studio Microphone', 'A microphone for recording clear voice for podcasts, narration and music.'),
	('Earbuds', 'Small in-ear headphones for listening to music and taking calls on the go.'),
	('Office Chair', 'A seat with back support for sitting comfortably through a long working day.'),
	('Standing Desk', 'A height-adjustable table that lets you work while standing up or sitting down.'),
	('Notebook Pack', 'A bundle of paper notebooks for writing notes by hand.'),
	('Desk Lamp', 'A small light for reading and working at a desk in a dim room.')
) AS d (name, description)
WHERE p.name = d.name AND p.description IS NULL;

ALTER TABLE sales.products FORCE ROW LEVEL SECURITY;

-- Policy documents, and their passages: ONE passage per numbered rule, with the line it came from, so an answer can cite
-- it. The company sits on the same row as the embedding, so the company filter and the distance search meet in one place.
CREATE TABLE sales.policy_documents (
	org_id text NOT NULL,
	document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,80}$'),
	title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	updated_at timestamptz NOT NULL DEFAULT now(),
	updated_by text NOT NULL,
	PRIMARY KEY (org_id, document_id)
);

CREATE TABLE sales.policy_passages (
	org_id text NOT NULL,
	document_id text NOT NULL,
	line integer NOT NULL CHECK (line > 0),
	content text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
	embedding vector(1024) NOT NULL,
	embedding_model text NOT NULL,
	PRIMARY KEY (org_id, document_id, line),
	FOREIGN KEY (org_id, document_id) REFERENCES sales.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Row-level security exactly as in step 6 (migration 0006).
DO $$
DECLARE
	t regclass;
BEGIN
	FOREACH t IN ARRAY ARRAY['sales.policy_documents'::regclass, 'sales.policy_passages'::regclass] LOOP
		EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
		EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
		EXECUTE format(
			$p$CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC
				USING (org_id = current_setting('app.tenant_id', true))
				WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
			t
		);
	END LOOP;
END
$$;

REVOKE ALL ON sales.policy_documents, sales.policy_passages FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.policy_documents, sales.policy_passages TO stockroom_step8_app;
-- TRUNCATE skips row-level security, so neither the connector nor the owner keeps it.
REVOKE TRUNCATE ON sales.policy_documents, sales.policy_passages FROM stockroom_step8_app;
DO $$
BEGIN
	EXECUTE format('REVOKE TRUNCATE ON sales.policy_documents, sales.policy_passages FROM %I', current_user);
END
$$;
