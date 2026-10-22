import type { DatabaseMetadata } from "@gptdba/core";

/** `tables` tables in schema:public, each with an id and a `ref_id` column; table N references table N-1. */
export function generatedMetadata(tables: number): DatabaseMetadata {
  const objects: DatabaseMetadata["objects"] = [];
  const columns: DatabaseMetadata["columns"] = [];
  const primaryKeys: DatabaseMetadata["primaryKeys"] = [];
  const foreignKeys: DatabaseMetadata["foreignKeys"] = [];
  const indexes: DatabaseMetadata["indexes"] = [];
  for (let i = 0; i < tables; i += 1) {
    const t = `table:public.t${i}`;
    objects.push({ id: t, schemaId: "schema:public", name: `t${i}`, kind: "table", searchText: `t${i}`, rowCount: i });
    columns.push(
      { id: `column:public.t${i}.id`, tableId: t, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" },
      { id: `column:public.t${i}.ref_id`, tableId: t, name: "ref_id", ordinal: 2, dataType: "integer", nullable: true, searchText: "ref" },
      { id: `column:public.t${i}.note`, tableId: t, name: "note", ordinal: 3, dataType: "text", nullable: true, searchText: "note", comment: "c" },
    );
    primaryKeys.push({ id: `pk:public.t${i}`, tableId: t, name: `t${i}_pkey`, columnIds: [`column:public.t${i}.id`] });
    indexes.push({ id: `idx:public.t${i}`, tableId: t, name: `t${i}_idx`, unique: false, columnIds: [`column:public.t${i}.ref_id`] });
    if (i > 0) {
      foreignKeys.push({
        id: `fk:public.t${i}.fk`,
        name: `t${i}_fk`,
        sourceTableId: t,
        sourceColumnIds: [`column:public.t${i}.ref_id`],
        targetTableId: `table:public.t${i - 1}`,
        targetColumnIds: [`column:public.t${i - 1}.id`],
      });
    }
  }
  return {
    catalog: { id: "catalog:app", name: "app" },
    server: { adapterId: "postgres", displayName: "PostgreSQL", version: "18" },
    schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
    objects,
    columns,
    primaryKeys,
    foreignKeys,
    indexes,
  };
}
