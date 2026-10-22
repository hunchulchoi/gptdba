import type { SearchDocument } from "../ports/searchBackend";

/**
 * Upper bound of one embedding input in characters. The provider limit is about 8000 tokens; CJK text can cost two or
 * more tokens per character, so the cap stays well below 8000 characters. Longer documents are cut, not skipped.
 */
export const MAX_EMBEDDING_INPUT_CHARS = 3000;

type EmbeddingInputFields = Pick<SearchDocument, "objectKind" | "schemaId" | "name" | "text" | "columns" | "tags">;

/**
 * The text sent to an embedding provider for one document (GPTWEB-18 §1): object name, schema, kind, column names,
 * tags and the free text (collected comments, team description/notes). Exactly the fields `search_documents.content_hash`
 * covers, so "same hash" means "same embedding input". No row data, DDL, credentials or user information.
 */
export function embeddingInput(doc: EmbeddingInputFields): string {
  const schema = doc.schemaId.startsWith("schema:") ? doc.schemaId.slice("schema:".length) : doc.schemaId;
  const lines = [`${doc.name} (${doc.objectKind}, ${schema})`];
  if (doc.columns && doc.columns.length > 0) {
    lines.push(`columns: ${doc.columns.join(", ")}`);
  }
  if (doc.tags && doc.tags.length > 0) {
    lines.push(`tags: ${doc.tags.join(", ")}`);
  }
  if (doc.text) {
    lines.push(doc.text);
  }
  return truncate(lines.join("\n"), MAX_EMBEDDING_INPUT_CHARS);
}

function truncate(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1; // never end on half a surrogate pair
  }
  return value.slice(0, end);
}
