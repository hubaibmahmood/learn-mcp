import type { Client } from "pg";
import { toVector } from "./embed.ts";
import type { Passage } from "./passages.ts";

// Writing one policy document, used by the add_policy_document tool and by the loading script (db/embed.ts). The caller
// opens the transaction and sets the company, so replacing a document is all or nothing.

export type NewDocument = { orgId: string; documentId: string; title: string; updatedBy: string; passages: Passage[]; vectors: number[][]; model: string };

export async function replaceDocument(client: Client, doc: NewDocument): Promise<boolean> {
	// Two replacements of the same document at once would collide: the second one waits.
	await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`policy:${doc.orgId}:${doc.documentId}`]);
	const old = await client.query("DELETE FROM sales.policy_documents WHERE org_id = $1 AND document_id = $2", [doc.orgId, doc.documentId]);
	await client.query("INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)", [doc.orgId, doc.documentId, doc.title, doc.updatedBy]);
	await client.query(
		`INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
		 SELECT $1, $2, t.line, t.content, t.embedding::vector, $3
		 FROM unnest($4::int[], $5::text[], $6::text[]) AS t(line, content, embedding)`,
		[doc.orgId, doc.documentId, doc.model, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), doc.vectors.map(toVector)],
	);
	return (old.rowCount ?? 0) > 0;
}
