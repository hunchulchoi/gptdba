import { AdapterRegistry, SchemaObjectKind } from "@gptdba/core";

const KINDS: SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];

/** One adapter's capabilities flattened into flags, so a doc or UI can lay adapters out side by side. */
export interface CapabilityMatrixColumn {
  adapterId: string;
  displayName: string;
  supportedVersions: string;
  collects: Record<SchemaObjectKind, boolean>;
  source: Record<SchemaObjectKind, boolean>;
  dataPreview: boolean;
  foreignKeys: boolean;
  indexes: boolean;
}

const flags = (present: readonly SchemaObjectKind[]) =>
  Object.fromEntries(KINDS.map((kind) => [kind, present.includes(kind)])) as Record<SchemaObjectKind, boolean>;

/** Adapter x capability matrix, one column per registered adapter in registration order. */
export function buildCapabilityMatrix(registry: AdapterRegistry): CapabilityMatrixColumn[] {
  return registry.list().map((adapter) => ({
    adapterId: adapter.id,
    displayName: adapter.displayName,
    supportedVersions: adapter.capabilities.supportedVersions ?? "not declared",
    collects: flags(adapter.capabilities.objectKinds),
    source: flags(adapter.capabilities.sourceKinds),
    dataPreview: adapter.capabilities.dataPreview,
    foreignKeys: adapter.capabilities.foreignKeys,
    indexes: adapter.capabilities.indexes,
  }));
}

const yesNo = (value: boolean) => (value ? "yes" : "no");

/** The full text of docs/capability-matrix.md. A test compares the file to this output, so the doc cannot drift. */
export function renderCapabilityMatrixDocument(registry: AdapterRegistry): string {
  const columns = buildCapabilityMatrix(registry);
  const row = (label: string, cell: (column: CapabilityMatrixColumn) => string) => `| ${label} | ${columns.map(cell).join(" | ")} |`;

  const lines = [
    "# DB capability matrix",
    "",
    "Generated from the adapters' declared `capabilities` (`packages/adapters/src/capabilityMatrix.ts`). Do not edit by hand:",
    "regenerate with `UPDATE_CAPABILITY_MATRIX=1 npm test -w @gptdba/adapters`. A test fails when this file differs from the code.",
    "",
    `| Capability | ${columns.map((column) => column.displayName).join(" | ")} |`,
    `| --- | ${columns.map(() => "---").join(" | ")} |`,
    ...KINDS.map((kind) => row(`Collect: ${kind}`, (column) => yesNo(column.collects[kind]))),
    ...KINDS.map((kind) => row(`DDL source: ${kind}`, (column) => yesNo(column.source[kind]))),
    row("Data preview", (column) => yesNo(column.dataPreview)),
    row("Foreign keys", (column) => yesNo(column.foreignKeys)),
    row("Indexes", (column) => yesNo(column.indexes)),
    "",
    "## Supported versions",
    "",
    "Notes only, not enforced at runtime: an unsupported server fails with the driver's own error.",
    "",
    ...columns.map((column) => `- ${column.displayName}: ${column.supportedVersions}`),
    "",
  ];
  return lines.join("\n");
}
