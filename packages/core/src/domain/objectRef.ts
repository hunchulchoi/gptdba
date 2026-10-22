import { NotFoundError, ObjectRef } from "../errors";
import { DatabaseMetadata, SchemaObjectMetadata } from "./types";

/**
 * The real schema name of an object. Ids escape characters ("oksung-demo" appears as `~oksung~2Ddemo`), so the name
 * must come from `metadata.schemas`, never from the id.
 */
export function schemaNameOf(object: Pick<SchemaObjectMetadata, "id" | "schemaId">, metadata: Pick<DatabaseMetadata, "schemas">): string {
  const schema = metadata.schemas.find((candidate) => candidate.id === object.schemaId);
  if (!schema) {
    throw new NotFoundError("Schema", object.schemaId);
  }
  return schema.name;
}

/** Resolves an object id to the names an adapter request needs. Throws NotFoundError for unknown ids. */
export function resolveObjectRef(metadata: Pick<DatabaseMetadata, "schemas" | "objects">, objectId: string): ObjectRef {
  const object = metadata.objects.find((candidate) => candidate.id === objectId);
  if (!object) {
    throw new NotFoundError("Schema object", objectId);
  }
  const signature = "signature" in object ? object.signature : undefined;
  return {
    schemaName: schemaNameOf(object, metadata),
    objectName: object.name,
    objectKind: object.kind,
    ...(signature ? { signature } : {}),
  };
}
