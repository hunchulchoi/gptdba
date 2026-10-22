import type { DbAdapterCapabilities } from "../adapters/dbAdapter";
import { isRelationalKind } from "../domain/schemaObjects";
import { SchemaObjectKind } from "../domain/types";

/** Without declared capabilities (unknown adapter) nothing is hidden. */
export function supportsObjectKind(capabilities: DbAdapterCapabilities | undefined, kind: SchemaObjectKind): boolean {
  return capabilities ? capabilities.objectKinds.includes(kind) : true;
}

/** Data preview needs both a relational object and an adapter that can query it. */
export function canPreviewData(capabilities: DbAdapterCapabilities | undefined, kind: SchemaObjectKind): boolean {
  return isRelationalKind(kind) && (capabilities?.dataPreview ?? true);
}

export function canShowSource(capabilities: DbAdapterCapabilities | undefined, kind: SchemaObjectKind): boolean {
  return capabilities ? capabilities.sourceKinds.includes(kind) : true;
}
