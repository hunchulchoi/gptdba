import { Client } from "pg";
import {
  DriverErrorRules,
  ObjectRef,
  redactionFor,
  previewObjectRef,
  classifyDriverError,
  permissionOperationFor,
  ConnectionSpec,
  ConnectionTestResult,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  DbAdapterCapabilities,
  DbObjectSourceRequest,
  InvalidArgumentError,
  ObjectDependencyMetadata,
  OperationCancelledError,
  OperationContext,
  OperationTimeoutError,
  ServerInfo,
  TableDataPreview,
  TableDataPreviewRequest,
  assertSourceSupported,
  createReferenceResolver,
  dependencyId,
  isGptdbaError,
  normalizeDependencies,
  withOperationContext,
} from "@gptdba/core";
import { normalizeStatisticsTimestamp } from "./statisticsTimestamp";

export interface PostgresMetadataRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  column_name: string;
  ordinal_position: number;
  data_type: string;
  character_maximum_length?: number | string | null;
  column_default?: string | null;
  is_nullable: "YES" | "NO";
  row_count?: number | string | null;
  stats_analyzed_at?: Date | string | null;
  table_comment?: string | null;
  column_comment?: string | null;
}

export interface PostgresForeignKeyRow {
  constraint_schema: string;
  constraint_name: string;
  source_table_schema: string;
  source_table_name: string;
  source_column_name: string;
  target_table_schema: string;
  target_table_name: string;
  target_column_name: string;
  ordinal_position: number;
}

export interface PostgresPrimaryKeyRow {
  constraint_schema: string;
  constraint_name: string;
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: number;
}

export interface PostgresIndexRow {
  index_schema: string;
  index_name: string;
  table_schema: string;
  table_name: string;
  column_name: string;
  unique: boolean;
  ordinal_position: number;
}

export interface PostgresSchemaObjectRow {
  schema_name: string;
  object_name: string;
  object_type: "FUNCTION" | "PROCEDURE" | "SEQUENCE" | "TRIGGER";
  /**
   * Routines: one canonical type name per IN/INOUT/VARIADIC argument (`format_type` under `search_path = pg_catalog`, so
   * user types are schema-qualified and arrays end in `[]`). An empty array means no arguments.
   */
  signature_types?: string[] | null;
  /** Triggers: the table the trigger is defined on. */
  table_name?: string | null;
}

interface PostgresVersionRow {
  version: string;
}

export const POSTGRES_METADATA_SQL = `
        select
          c.table_schema,
          c.table_name,
          t.table_type,
          c.column_name,
          c.ordinal_position,
          c.data_type,
          c.character_maximum_length,
          c.column_default,
          c.is_nullable,
          obj_description(table_class.oid) as table_comment,
          col_description(table_class.oid, c.ordinal_position::int) as column_comment,
          -- Statistics estimate. Unknown (null), not 0, when the table was never analyzed/vacuumed
          -- and reports no live tuples (e.g. after a stats reset or for partitioned parents).
          case
            when t.table_type = 'BASE TABLE'
             and (
               table_stats.n_live_tup > 0
               or greatest(
                 table_stats.last_analyze,
                 table_stats.last_autoanalyze,
                 table_stats.last_vacuum,
                 table_stats.last_autovacuum
               ) is not null
             )
            then table_stats.n_live_tup
            else null
          end as row_count,
          case
            when t.table_type = 'BASE TABLE'
            then greatest(table_stats.last_analyze, table_stats.last_autoanalyze)
            else null
          end as stats_analyzed_at
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema
         and t.table_name = c.table_name
        left join pg_namespace table_ns
          on table_ns.nspname = c.table_schema
        left join pg_class table_class
          on table_class.relnamespace = table_ns.oid
         and table_class.relname = c.table_name
        left join pg_stat_all_tables table_stats
          on table_stats.relid = table_class.oid
        where c.table_schema not in ('pg_catalog', 'information_schema')
        order by c.table_schema, c.table_name, c.ordinal_position
      `;

/**
 * Identity argument types as a text[] (one element per argument), independent of server version: only IN/INOUT/VARIADIC
 * arguments count, which matches PostgreSQL's own identity-argument semantics. `proargtypes` is NOT used on its own
 * because it includes OUT parameters of procedures from PG14 but not in PG11-13. When `proallargtypes` is null every
 * argument in `proargtypes` is an IN argument. Must run with `search_path = pg_catalog` (see withCatalogSearchPath) so
 * `format_type` output does not depend on the session.
 */
export function postgresIdentityArgumentTypesSql(allArgTypes: string, argTypes: string, argModes: string): string {
  return `array(
    select format_type(a.t, null)
    from unnest(coalesce(${allArgTypes}, ${argTypes}::oid[]), ${argModes}) with ordinality as a(t, m, ord)
    where coalesce(a.m::text, 'i') in ('i', 'b', 'v')
    order by a.ord
  )`;
}

/** Routine part of the collect union (run inside withCatalogSearchPath). */
export const POSTGRES_ROUTINE_SQL = `
        select
          n.nspname as schema_name,
          p.proname as object_name,
          case p.prokind when 'p' then 'PROCEDURE' else 'FUNCTION' end as object_type,
          ${postgresIdentityArgumentTypesSql("p.proallargtypes", "p.proargtypes", "p.proargmodes")} as signature_types
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where p.prokind in ('f', 'p')
          and n.nspname not in ('pg_catalog', 'information_schema')
          and (pg_has_role(p.proowner, 'USAGE') or has_function_privilege(p.oid, 'EXECUTE'))
        order by n.nspname, object_type, p.proname, signature_types
      `;


/** One catalog dependency edge (GPTWEB-25): `src` uses `dst`. `*_cls` is the catalog the oid lives in. */
export interface PostgresDependencyRow {
  src_cls: "pg_class" | "pg_proc" | "pg_trigger";
  src_schema: string;
  src_name: string;
  /** pg_class.relkind or pg_proc.prokind of the source. */
  src_sub: string;
  src_signature?: string[] | null;
  /** Triggers: the table the trigger is defined on. */
  src_table?: string | null;
  dst_cls: "pg_class" | "pg_proc";
  dst_schema: string;
  dst_name: string;
  dst_sub: string;
  dst_signature?: string[] | null;
}

/**
 * Catalog dependencies in one bounded query (never per object). Run inside withCatalogSearchPath so routine signatures
 * match the collected ids. Edges: views (pg_rewrite -> pg_depend: relations, sequences, routines), triggers (their table
 * and tgfoid), tables -> sequences (column default `n`, serial/identity ownership `a`/`i`), routines -> relations and
 * routines (SQL-standard bodies, PG14+; older servers simply record none, so no version check is needed).
 */
export const POSTGRES_DEPENDENCY_SQL = `
with raw_edges as (
  select 'pg_class' as src_cls, rw.ev_class as src_oid, case when d.refclassid = 'pg_proc'::regclass then 'pg_proc' else 'pg_class' end as dst_cls, d.refobjid as dst_oid
  from pg_rewrite rw
  join pg_class v on v.oid = rw.ev_class and v.relkind = 'v'
  join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = rw.oid
   and d.refclassid in ('pg_class'::regclass, 'pg_proc'::regclass)
  where not (d.refclassid = 'pg_class'::regclass and d.refobjid = rw.ev_class)
  union
  select 'pg_trigger', t.oid, 'pg_class', t.tgrelid from pg_trigger t where not t.tgisinternal
  union
  select 'pg_trigger', t.oid, 'pg_proc', t.tgfoid from pg_trigger t where not t.tgisinternal
  union
  select 'pg_class', ad.adrelid, 'pg_class', d.refobjid
  from pg_depend d
  join pg_attrdef ad on ad.oid = d.objid
  join pg_class sc on sc.oid = d.refobjid and sc.relkind = 'S'
  where d.classid = 'pg_attrdef'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype = 'n'
  union
  select 'pg_class', d.refobjid, 'pg_class', d.objid
  from pg_depend d
  join pg_class sc on sc.oid = d.objid and sc.relkind = 'S'
  where d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i') and d.refobjsubid > 0
  union
  select 'pg_proc', d.objid, case when d.refclassid = 'pg_proc'::regclass then 'pg_proc' else 'pg_class' end, d.refobjid
  from pg_depend d
  where d.classid = 'pg_proc'::regclass and d.refclassid in ('pg_class'::regclass, 'pg_proc'::regclass) and not (d.refclassid = d.classid and d.refobjid = d.objid)
),
objs as (
  select c.oid, 'pg_class' as cls, n.nspname::text as nspname, c.relname::text as name, c.relkind::text as sub,
         null::text[] as signature, null::text as table_name
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
  union all
  select p.oid, 'pg_proc', n.nspname::text, p.proname::text, p.prokind::text,
         ${postgresIdentityArgumentTypesSql("p.proallargtypes", "p.proargtypes", "p.proargmodes")}, null
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where p.prokind in ('f', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
  union all
  select t.oid, 'pg_trigger', tn.nspname::text, t.tgname::text, 't', null, tc.relname::text
  from pg_trigger t
  join pg_class tc on tc.oid = t.tgrelid
  join pg_namespace tn on tn.oid = tc.relnamespace
  where not t.tgisinternal and tn.nspname not in ('pg_catalog', 'information_schema')
)
select e.src_cls, s.nspname as src_schema, s.name as src_name, s.sub as src_sub, s.signature as src_signature, s.table_name as src_table,
       e.dst_cls, d.nspname as dst_schema, d.name as dst_name, d.sub as dst_sub, d.signature as dst_signature
from raw_edges e
join objs s on s.oid = e.src_oid and s.cls = e.src_cls
join objs d on d.oid = e.dst_oid and d.cls = e.dst_cls
order by 2, 3, 8, 9
`;

/** Bodies of the languages whose dependencies the catalog cannot know (PL/pgSQL, SQL-language functions without a SQL-standard body). */
export const POSTGRES_ROUTINE_BODY_SQL = `
select n.nspname as schema_name, p.proname as object_name,
       case p.prokind when 'p' then 'PROCEDURE' else 'FUNCTION' end as object_type,
       ${postgresIdentityArgumentTypesSql("p.proallargtypes", "p.proargtypes", "p.proargmodes")} as signature_types,
       left(p.prosrc, 1000000) as body
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
join pg_language l on l.oid = p.prolang
where p.prokind in ('f', 'p') and l.lanname in ('plpgsql', 'sql')
  and n.nspname not in ('pg_catalog', 'information_schema')
  and p.prosrc <> ''
order by n.nspname, object_type, p.proname, signature_types
`;

export interface PostgresRoutineBodyRow extends PostgresSchemaObjectRow {
  body: string | null;
}

/** SQL expression: ` SERVER x OPTIONS (...)` for the foreign table `ro` (empty when the catalog row is missing). */
const POSTGRES_FOREIGN_SERVER_CLAUSE_SQL = `coalesce((select format(' SERVER %I', fs.srvname)
                        || case when ft.ftoptions is not null then ' OPTIONS (' || array_to_string(array(
                             select format('%I %L', split_part(o, '=', 1), substr(o, strpos(o, '=') + 1)) from unnest(ft.ftoptions) as o), ', ') || ')' else '' end
                      from pg_foreign_table ft join pg_foreign_server fs on fs.oid = ft.ftserver where ft.ftrelid = ro.oid), '')`;

/** Scalar subquery: `CREATE SEQUENCE ...;` with every option spelled out, for the sequence whose oid is `oid`. */
function postgresSequenceDdlSql(oid: string): string {
  return `(select format('CREATE SEQUENCE %I.%I AS %s INCREMENT BY %s MINVALUE %s MAXVALUE %s START WITH %s CACHE %s %s;',
            seq_ns.nspname, seq_c.relname, format_type(s.seqtypid, null), s.seqincrement, s.seqmin, s.seqmax, s.seqstart, s.seqcache,
            case when s.seqcycle then 'CYCLE' else 'NO CYCLE' end)
          from pg_sequence s
          join pg_class seq_c on seq_c.oid = s.seqrelid
          join pg_namespace seq_ns on seq_ns.oid = seq_c.relnamespace
          where s.seqrelid = ${oid})`;
}

/**
 * Parameters: $1 schema, $2 name, $3 object kind, $4 routine identity argument types (text[], nullable).
 * Routine and table/sequence lookups run inside withCatalogSearchPath so type and constraint text is schema-qualified and
 * canonical; views keep the session search_path (view definitions are rendered relative to it).
 * Relations and routines live in different namespaces, so each kind only looks at its own catalog; a routine is resolved
 * by name AND identity signature, or by name alone only when that name is not overloaded (see candidate_count).
 *
 * Relation DDL is assembled from the catalogs as statements ordered by `ord`:
 *   10 owned sequences, 20 the CREATE itself (columns, defaults, identity, generated, PK/UNIQUE/CHECK/EXCLUDE inline),
 *   24/25 partition-local defaults, NOT NULL and constraints, 30 FOREIGN KEY (ALTER TABLE, so referenced tables need not exist yet), 40 indexes not backed by a constraint,
 *   50 ALTER SEQUENCE ... OWNED BY, 60 COMMENT ON.
 */
export const POSTGRES_OBJECT_SOURCE_SQL = `
with relation_object as (
  select c.oid, c.relkind, c.relname, n.nspname, c.relpersistence, c.relispartition, c.relispopulated, c.reloptions,
         case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as partition_key,
         case when c.relispartition then pg_get_expr(c.relpartbound, c.oid) end as partition_bound
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and c.relname = $2 and $3 not in ('function', 'procedure')
),
routine_candidates as (
  select p.oid,
         ${postgresIdentityArgumentTypesSql("p.proallargtypes", "p.proargtypes", "p.proargmodes")} as signature_types,
         count(*) over () as candidate_count
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = $1 and p.proname = $2
    and p.prokind = case $3 when 'procedure' then 'p' else 'f' end
    and $3 in ('function', 'procedure')
),
routine_object as (
  select oid
  from routine_candidates
  where ($4::text[] is not null and signature_types = $4::text[])
     or ($4::text[] is null and candidate_count = 1)
),
body_lines as (
  select 1 as grp, a.attnum::int as n, a.attname::text as name,
    format('  %I %s%s%s%s%s', a.attname, format_type(a.atttypid, a.atttypmod),
      case when co.oid is not null then format(' COLLATE %I.%I', cn.nspname, co.collname) else '' end,
      case when a.attidentity in ('a', 'd') then
        format(' GENERATED %s AS IDENTITY', case a.attidentity when 'a' then 'ALWAYS' else 'BY DEFAULT' end)
        || coalesce((select format(' (SEQUENCE NAME %I.%I INCREMENT BY %s MINVALUE %s MAXVALUE %s START WITH %s CACHE %s %s)',
                        idn.nspname, idc.relname, s.seqincrement, s.seqmin, s.seqmax, s.seqstart, s.seqcache, case when s.seqcycle then 'CYCLE' else 'NO CYCLE' end)
                     from pg_depend dep
                     join pg_sequence s on s.seqrelid = dep.objid
                     join pg_class idc on idc.oid = s.seqrelid
                     join pg_namespace idn on idn.oid = idc.relnamespace
                     where dep.classid = 'pg_class'::regclass and dep.refclassid = 'pg_class'::regclass
                       and dep.refobjid = a.attrelid and dep.refobjsubid = a.attnum and dep.deptype = 'i'), '')
        else '' end,
      case when coalesce(to_jsonb(a) ->> 'attgenerated', '') in ('s', 'v') and d.adbin is not null then
        format(' GENERATED ALWAYS AS (%s) %s', pg_get_expr(d.adbin, d.adrelid), case to_jsonb(a) ->> 'attgenerated' when 's' then 'STORED' else 'VIRTUAL' end)
      when d.adbin is not null and a.attidentity = '' then ' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid)
      else '' end,
      case when a.attnotnull then ' NOT NULL' else '' end) as line
  from relation_object ro
  join pg_attribute a on a.attrelid = ro.oid and a.attnum > 0 and not a.attisdropped
  join pg_type t on t.oid = a.atttypid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  left join pg_collation co on co.oid = a.attcollation and a.attcollation <> t.typcollation
  left join pg_namespace cn on cn.oid = co.collnamespace
  where ro.relkind in ('r', 'p', 'f') and not ro.relispartition and a.attislocal
  union all
  select 2, 0, con.conname::text, format('  CONSTRAINT %I %s', con.conname, pg_get_constraintdef(con.oid, true))
  from relation_object ro
  join pg_constraint con on con.conrelid = ro.oid
  where ro.relkind in ('r', 'p') and not ro.relispartition and con.contype in ('p', 'u', 'c', 'x')
    and con.conislocal and con.conparentid = 0
),
relation_statements as (
  -- sequences owned by a column (serial) must exist before the table whose default calls nextval() on them
  select 10 as ord, sc.relname::text as sub, ${postgresSequenceDdlSql("sc.oid")} as stmt
  from relation_object ro
  join pg_depend dep on dep.refclassid = 'pg_class'::regclass and dep.refobjid = ro.oid and dep.classid = 'pg_class'::regclass and dep.deptype = 'a'
  join pg_class sc on sc.oid = dep.objid and sc.relkind = 'S'
  where ro.relkind in ('r', 'p')
  union all
  select 20, '',
    case
      when ro.relkind in ('v', 'm') then
        format('CREATE %s %I.%I%s AS\n%s%s;',
          case ro.relkind when 'm' then 'MATERIALIZED VIEW' else 'VIEW' end, ro.nspname, ro.relname,
          case when ro.reloptions is not null then ' WITH (' || array_to_string(ro.reloptions, ', ') || ')' else '' end,
          rtrim(pg_get_viewdef(ro.oid, true), E';\n '),
          case when ro.relkind = 'm' then case when ro.relispopulated then E'\nWITH DATA' else E'\nWITH NO DATA' end else '' end)
      when ro.relkind = 'S' then ${postgresSequenceDdlSql("ro.oid")}
      when ro.relispartition then
        format('CREATE %s%s %I.%I PARTITION OF %s %s%s%s;',
          case when ro.relpersistence = 'u' then 'UNLOGGED ' else '' end,
          case when ro.relkind = 'f' then 'FOREIGN TABLE' else 'TABLE' end, ro.nspname, ro.relname,
          (select format('%I.%I', pn.nspname, pc.relname) from pg_inherits i join pg_class pc on pc.oid = i.inhparent join pg_namespace pn on pn.oid = pc.relnamespace where i.inhrelid = ro.oid limit 1),
          ro.partition_bound,
          coalesce(' PARTITION BY ' || ro.partition_key, ''),
          case when ro.relkind = 'f' then ${POSTGRES_FOREIGN_SERVER_CLAUSE_SQL} else '' end)
      else
        format('CREATE %s%s %I.%I (\n%s\n)%s%s%s%s;',
          case when ro.relpersistence = 'u' then 'UNLOGGED ' else '' end,
          case when ro.relkind = 'f' then 'FOREIGN TABLE' else 'TABLE' end,
          ro.nspname, ro.relname,
          coalesce((select string_agg(line, ',' || chr(10) order by grp, n, name) from body_lines), ''),
          coalesce((select ' INHERITS (' || string_agg(format('%I.%I', pn.nspname, pc.relname), ', ' order by i.inhseqno) || ')'
                    from pg_inherits i join pg_class pc on pc.oid = i.inhparent join pg_namespace pn on pn.oid = pc.relnamespace
                    where i.inhrelid = ro.oid and ro.relkind <> 'p'), ''),
          coalesce(' PARTITION BY ' || ro.partition_key, ''),
          case when ro.relkind <> 'f' and ro.reloptions is not null then ' WITH (' || array_to_string(ro.reloptions, ', ') || ')' else '' end,
          case when ro.relkind = 'f' then ${POSTGRES_FOREIGN_SERVER_CLAUSE_SQL} else '' end)
    end
  from relation_object ro
  union all
  select 24, lpad(a.attnum::text, 6, '0') || 'd',
    format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %s;', ro.nspname, ro.relname, a.attname, pg_get_expr(d.adbin, d.adrelid))
  from relation_object ro
  join pg_inherits i on i.inhrelid = ro.oid
  join pg_attribute a on a.attrelid = ro.oid and a.attnum > 0 and not a.attisdropped
  join pg_attribute pa on pa.attrelid = i.inhparent and pa.attname = a.attname and not pa.attisdropped
  join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  left join pg_attrdef pd on pd.adrelid = pa.attrelid and pd.adnum = pa.attnum
  where ro.relispartition and ro.relkind in ('r', 'p') and a.attidentity = ''
    and coalesce(to_jsonb(a) ->> 'attgenerated', '') not in ('s', 'v')
    and (pd.adbin is null or pg_get_expr(d.adbin, d.adrelid) is distinct from pg_get_expr(pd.adbin, pd.adrelid))
  union all
  select 24, lpad(a.attnum::text, 6, '0') || 'n',
    format('ALTER TABLE %I.%I ALTER COLUMN %I SET NOT NULL;', ro.nspname, ro.relname, a.attname)
  from relation_object ro
  join pg_inherits i on i.inhrelid = ro.oid
  join pg_attribute a on a.attrelid = ro.oid and a.attnum > 0 and not a.attisdropped
  join pg_attribute pa on pa.attrelid = i.inhparent and pa.attname = a.attname and not pa.attisdropped
  where ro.relispartition and ro.relkind in ('r', 'p') and a.attnotnull and not pa.attnotnull
  union all
  -- constraints declared on the partition itself (those inherited from the parent have conparentid <> 0 or are not local)
  select 25, con.conname::text,
    format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s;', ro.nspname, ro.relname, con.conname, pg_get_constraintdef(con.oid, true))
  from relation_object ro
  join pg_constraint con on con.conrelid = ro.oid
  where ro.relispartition and ro.relkind in ('r', 'p') and con.contype in ('p', 'u', 'c', 'x') and con.conislocal and con.conparentid = 0
  union all
  select 30, con.conname::text,
    format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s;', ro.nspname, ro.relname, con.conname, pg_get_constraintdef(con.oid, true))
  from relation_object ro
  join pg_constraint con on con.conrelid = ro.oid
  where ro.relkind in ('r', 'p') and con.contype = 'f' and con.conislocal and con.conparentid = 0
  union all
  select 40, ic.relname::text, pg_get_indexdef(i.indexrelid) || ';'
  from relation_object ro
  join pg_index i on i.indrelid = ro.oid
  join pg_class ic on ic.oid = i.indexrelid
  where ro.relkind in ('r', 'p', 'm')
    and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid and con.conrelid = ro.oid)
    and not exists (select 1 from pg_inherits ii where ii.inhrelid = i.indexrelid)
  union all
  select 50, ro.relname::text,
    format('ALTER SEQUENCE %I.%I OWNED BY %I.%I.%I;', ro.nspname, ro.relname, tn.nspname, tc.relname, ta.attname)
  from relation_object ro
  join pg_depend dep on dep.classid = 'pg_class'::regclass and dep.objid = ro.oid and dep.refclassid = 'pg_class'::regclass and dep.deptype = 'a'
  join pg_class tc on tc.oid = dep.refobjid
  join pg_namespace tn on tn.oid = tc.relnamespace
  join pg_attribute ta on ta.attrelid = tc.oid and ta.attnum = dep.refobjsubid
  where ro.relkind = 'S'
  union all
  select 50, sc.relname::text,
    format('ALTER SEQUENCE %I.%I OWNED BY %I.%I.%I;', sn.nspname, sc.relname, ro.nspname, ro.relname, a.attname)
  from relation_object ro
  join pg_depend dep on dep.refclassid = 'pg_class'::regclass and dep.refobjid = ro.oid and dep.classid = 'pg_class'::regclass and dep.deptype = 'a'
  join pg_class sc on sc.oid = dep.objid and sc.relkind = 'S'
  join pg_namespace sn on sn.oid = sc.relnamespace
  join pg_attribute a on a.attrelid = ro.oid and a.attnum = dep.refobjsubid
  where ro.relkind in ('r', 'p')
  union all
  select 60, '',
    format('COMMENT ON %s %I.%I IS %L;',
      case ro.relkind when 'v' then 'VIEW' when 'm' then 'MATERIALIZED VIEW' when 'S' then 'SEQUENCE' when 'f' then 'FOREIGN TABLE' else 'TABLE' end,
      ro.nspname, ro.relname, obj_description(ro.oid, 'pg_class'))
  from relation_object ro
  where obj_description(ro.oid, 'pg_class') is not null
  union all
  select 61, lpad(a.attnum::text, 6, '0'),
    format('COMMENT ON COLUMN %I.%I.%I IS %L;', ro.nspname, ro.relname, a.attname, col_description(ro.oid, a.attnum))
  from relation_object ro
  join pg_attribute a on a.attrelid = ro.oid and a.attnum > 0 and not a.attisdropped
  where ro.relkind in ('r', 'p', 'f', 'v', 'm') and col_description(ro.oid, a.attnum) is not null
),
relation_source as (
  select string_agg(stmt, chr(10) order by ord, sub) as source from relation_statements
)
select coalesce(
  case
    when exists (select 1 from routine_object) then (select pg_get_functiondef(oid) from routine_object)
    else (select source from relation_source)
  end,
  case when to_regclass(format('%I.%I', $1, $2)) is null then null end
) as source,
(select max(candidate_count) from routine_candidates)::int as candidate_count
`;

/** The slice of `pg.Client` the adapter uses; tests inject a fake instead of mocking the module. */
export interface PostgresClientLike {
  connect(): Promise<unknown>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[]; fields?: { name: string }[] }>;
  end(): Promise<void>;
}

export interface PostgresClientConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
  /** Connection acquisition deadline, taken from the operation's timeoutMs. */
  connectionTimeoutMillis?: number;
}

export interface PostgresAdapterOptions {
  createClient?: (config: PostgresClientConfig) => PostgresClientLike;
}

/** PostgreSQL SQLSTATEs (GPTWEB-36): 42501 insufficient_privilege; 28P01/28000 authentication. */
export const POSTGRES_ERROR_RULES: DriverErrorRules = {
  permission: ["42501"],
  auth: ["28P01", "28000"],
};

export class PostgresAdapter implements DatabaseAdapter {
  readonly id = "postgres";
  readonly displayName = "PostgreSQL";
  readonly connectionForm = { defaultPort: 5432, databaseLabel: "데이터베이스" };
  readonly capabilities: DbAdapterCapabilities = {
    // information_schema tables/views + routines + sequences + triggers; no packages. POSTGRES_OBJECT_SOURCE_SQL has no trigger branch.
    objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
    sourceKinds: ["table", "view", "procedure", "function", "sequence"],
    dataPreview: true,
    foreignKeys: true,
    indexes: true,
    dependencies: { catalog: ["view", "trigger", "table", "function", "procedure"], parsed: ["function", "procedure"] },
    supportedVersions: "11+ (information_schema.routines reports PROCEDURE from 11; developed against 15)",
  };

  private readonly createClient: (config: PostgresClientConfig) => PostgresClientLike;

  constructor(options: PostgresAdapterOptions = {}) {
    this.createClient = options.createClient ?? ((config) => new Client(config));
  }

  async testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult> {
    try {
      await this.withClient(spec, credentials, ctx, "testConnection", undefined, (client) => client.query("select 1"));
      return { ok: true, message: "Connection successful" };
    } catch (error) {
      if (error instanceof OperationTimeoutError || error instanceof OperationCancelledError) {
        throw error;
      }
      // Typed errors carry fixed public text; anything else is reported generically (never the raw driver message).
      return { ok: false, message: isGptdbaError(error) ? error.message : "Connection failed" };
    }
  }

  async getServerInfo(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ServerInfo> {
    return this.withClient(spec, credentials, ctx, "getServerInfo", undefined, async (client) => {
      const result = await client.query<PostgresVersionRow>("select version()");
      return { adapterId: this.id, version: formatPostgresServerVersion(result.rows[0]?.version) };
    });
  }

  async collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    return this.withClient(spec, credentials, ctx, "collect", undefined, async (client) => {
      const result = await client.query<PostgresMetadataRow>(POSTGRES_METADATA_SQL);
      const versionResult = await client.query<PostgresVersionRow>("select version()");
      const foreignKeyResult = await client.query<PostgresForeignKeyRow>(`
        select
          constraint_ns.nspname as constraint_schema,
          constraint_record.conname as constraint_name,
          source_ns.nspname as source_table_schema,
          source_table.relname as source_table_name,
          source_attribute.attname as source_column_name,
          target_ns.nspname as target_table_schema,
          target_table.relname as target_table_name,
          target_attribute.attname as target_column_name,
          key_columns.ordinality::int as ordinal_position
        from pg_constraint constraint_record
        join pg_namespace constraint_ns
          on constraint_ns.oid = constraint_record.connamespace
        join pg_class source_table
          on source_table.oid = constraint_record.conrelid
        join pg_namespace source_ns
          on source_ns.oid = source_table.relnamespace
        join pg_class target_table
          on target_table.oid = constraint_record.confrelid
        join pg_namespace target_ns
          on target_ns.oid = target_table.relnamespace
        join unnest(constraint_record.conkey, constraint_record.confkey) with ordinality as key_columns(source_attnum, target_attnum, ordinality)
          on true
        join pg_attribute source_attribute
          on source_attribute.attrelid = source_table.oid
         and source_attribute.attnum = key_columns.source_attnum
        join pg_attribute target_attribute
          on target_attribute.attrelid = target_table.oid
         and target_attribute.attnum = key_columns.target_attnum
        where constraint_record.contype = 'f'
          and source_ns.nspname not in ('pg_catalog', 'information_schema')
          and target_ns.nspname not in ('pg_catalog', 'information_schema')
        order by constraint_ns.nspname, constraint_record.conname, key_columns.ordinality
      `);
      const primaryKeyResult = await client.query<PostgresPrimaryKeyRow>(`
        select
          constraint_ns.nspname as constraint_schema,
          constraint_record.conname as constraint_name,
          table_ns.nspname as table_schema,
          table_record.relname as table_name,
          attribute_record.attname as column_name,
          key_columns.ordinality::int as ordinal_position
        from pg_constraint constraint_record
        join pg_namespace constraint_ns
          on constraint_ns.oid = constraint_record.connamespace
        join pg_class table_record
          on table_record.oid = constraint_record.conrelid
        join pg_namespace table_ns
          on table_ns.oid = table_record.relnamespace
        join unnest(constraint_record.conkey) with ordinality as key_columns(attnum, ordinality)
          on true
        join pg_attribute attribute_record
          on attribute_record.attrelid = table_record.oid
         and attribute_record.attnum = key_columns.attnum
        where constraint_record.contype = 'p'
          and table_ns.nspname not in ('pg_catalog', 'information_schema')
        order by constraint_ns.nspname, constraint_record.conname, key_columns.ordinality
      `);
      const indexResult = await client.query<PostgresIndexRow>(`
        select
          index_ns.nspname as index_schema,
          index_record.relname as index_name,
          table_ns.nspname as table_schema,
          table_record.relname as table_name,
          attribute_record.attname as column_name,
          index_info.indisunique as unique,
          key_columns.ordinality::int as ordinal_position
        from pg_index index_info
        join pg_class index_record
          on index_record.oid = index_info.indexrelid
        join pg_namespace index_ns
          on index_ns.oid = index_record.relnamespace
        join pg_class table_record
          on table_record.oid = index_info.indrelid
        join pg_namespace table_ns
          on table_ns.oid = table_record.relnamespace
        join unnest(index_info.indkey) with ordinality as key_columns(attnum, ordinality)
          on key_columns.attnum > 0
        join pg_attribute attribute_record
          on attribute_record.attrelid = table_record.oid
         and attribute_record.attnum = key_columns.attnum
        where table_ns.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by index_ns.nspname, index_record.relname, key_columns.ordinality
      `);
      const routineResult = await withCatalogSearchPath(client, () => client.query<PostgresSchemaObjectRow>(POSTGRES_ROUTINE_SQL));
      const otherObjectResult = await client.query<PostgresSchemaObjectRow>(`
        select sequence_schema as schema_name, sequence_name as object_name, 'SEQUENCE' as object_type, null::text as table_name
        from information_schema.sequences
        where sequence_schema not in ('pg_catalog', 'information_schema')
        union all
        select distinct trigger_schema, trigger_name, 'TRIGGER', event_object_table::text
        from information_schema.triggers
        where trigger_schema not in ('pg_catalog', 'information_schema')
        order by schema_name, object_type, object_name, table_name
      `);
      const schemaObjectResult = { rows: [...routineResult.rows, ...otherObjectResult.rows] };
      const dependencyResult = await withCatalogSearchPath(client, () => client.query<PostgresDependencyRow>(POSTGRES_DEPENDENCY_SQL));
      const bodyResult = await withCatalogSearchPath(client, () => client.query<PostgresRoutineBodyRow>(POSTGRES_ROUTINE_BODY_SQL));

      const metadata = normalizePostgresMetadataRows(
        spec.database,
        result.rows,
        versionResult.rows[0]?.version,
        foreignKeyResult.rows,
        primaryKeyResult.rows,
        indexResult.rows,
        schemaObjectResult.rows,
      );
      return { ...metadata, dependencies: normalizePostgresDependencies(metadata, dependencyResult.rows, bodyResult.rows) };
    });
  }

  async previewData(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: TableDataPreviewRequest,
    ctx?: OperationContext,
  ): Promise<TableDataPreview> {
    const limit = normalizePreviewLimit(request.limit);
    return this.withClient(spec, credentials, ctx, "previewData", previewObjectRef(request), async (client) => {
      const result = await client.query<Record<string, unknown>>(
        `select * from ${quotePostgresIdentifier(request.schemaName)}.${quotePostgresIdentifier(request.tableName)} limit $1`,
        [limit + 1],
      );
      const columns = (result.fields ?? []).map((field) => field.name);
      const rows = result.rows.slice(0, limit).map((row) => columns.map((column) => formatPreviewValue(row[column])));
      return {
        columns,
        rows,
        limit,
        truncated: result.rows.length > limit,
      };
    });
  }

  async getObjectSource(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: DbObjectSourceRequest,
    ctx?: OperationContext,
  ): Promise<string> {
    assertSourceSupported(this, request.objectKind);
    return this.withClient(spec, credentials, ctx, "getObjectSource", request, async (client) => {
      const isRoutine = request.objectKind === "function" || request.objectKind === "procedure";
      const run = () =>
        client.query<{ source?: string | null; candidate_count?: number | null }>(POSTGRES_OBJECT_SOURCE_SQL, [
          request.schemaName,
          request.objectName,
          request.objectKind,
          request.signature ?? null,
        ]);
      // Views keep the session search_path (view definitions are rendered relative to it); routines, tables and sequences
      // need canonical, schema-qualified type and constraint text.
      const result = request.objectKind === "view" ? await run() : await withCatalogSearchPath(client, run);
      if (isRoutine && request.signature === undefined && (result.rows[0]?.candidate_count ?? 0) > 1) {
        throw new InvalidArgumentError(
          `${request.schemaName}.${request.objectName} is overloaded; pass the routine signature to pick one`,
        );
      }
      return result.rows.find((row) => row.source)?.source ?? "";
    });
  }

  /** Connects, runs `fn`, always closes. Abort/timeout closes the client so an in-flight query is released. */
  private withClient<T>(
    spec: ConnectionSpec,
    credentials: Credentials,
    ctx: OperationContext | undefined,
    operation: string,
    objectRef: ObjectRef | undefined,
    fn: (client: PostgresClientLike) => Promise<T>,
  ): Promise<T> {
    return withOperationContext(
      ctx,
      async (signal) => {
        let client: PostgresClientLike | undefined;
        const closeOnAbort = () => void client?.end().catch(() => undefined);
        signal.addEventListener("abort", closeOnAbort, { once: true });
        try {
          try {
            // Constructing the client (and its config) can throw too; it belongs inside the classified connect phase.
            client = this.createClient(toClientConfig(spec, credentials, ctx));
            await client.connect();
          } catch (error) {
            throw classifyDriverError(error, { adapterId: this.id, operation: "connect", phase: "connect", redaction: redactionFor(spec, credentials), rules: POSTGRES_ERROR_RULES });
          }
          if (signal.aborted) {
            // The connection completed after cancellation/timeout: release it without running anything.
            throw new OperationCancelledError(`postgres ${operation}`);
          }
          try {
            return await fn(client);
          } catch (error) {
            throw isGptdbaError(error)
              ? error
              : classifyDriverError(error, { adapterId: this.id, operation: permissionOperationFor(operation), objectRef, redaction: redactionFor(spec, credentials), rules: POSTGRES_ERROR_RULES });
          }
        } finally {
          signal.removeEventListener("abort", closeOnAbort);
          await client?.end().catch(() => undefined);
        }
      },
      `postgres ${operation}`,
    );
  }
}

/**
 * Runs `fn` in a read-only transaction with `search_path = pg_catalog`, so `format_type` qualifies every non-catalog type
 * (`public.mytype`, `integer[]`) regardless of the session's search_path. Chosen over hand-built `nspname || typname`
 * because format_type already handles arrays, quoting and typmod-free names consistently. `pg_temp` is listed last so
 * it is not searched implicitly before pg_catalog.
 */
async function withCatalogSearchPath<T>(client: PostgresClientLike, fn: () => Promise<T>): Promise<T> {
  await client.query("begin read only");
  try {
    await client.query("set local search_path = pg_catalog, pg_temp");
    const result = await fn();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

export function normalizePostgresMetadataRows(
  catalogName: string,
  rows: PostgresMetadataRow[],
  serverVersion?: string,
  foreignKeyRows: PostgresForeignKeyRow[] = [],
  primaryKeyRows: PostgresPrimaryKeyRow[] = [],
  indexRows: PostgresIndexRow[] = [],
  schemaObjectRows: PostgresSchemaObjectRow[] = [],
): DatabaseMetadata {
  const catalog = { id: `catalog:${catalogName}`, name: catalogName };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const tableMap = new Map<string, DatabaseMetadata["objects"][number]>();
  const columns: DatabaseMetadata["columns"] = [];

  for (const row of rows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.table_schema)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.table_schema });
    }

    const tableId = tableMetadataId(row.table_schema, row.table_name);
    if (!tableMap.has(tableId)) {
      const rowCount = normalizeRowCount(row.row_count);
      const rowCountAnalyzedAt = rowCount === undefined ? undefined : normalizeStatisticsTimestamp(row.stats_analyzed_at);
      const tableComment = normalizeComment(row.table_comment);
      tableMap.set(tableId, {
        id: tableId,
        schemaId,
        name: row.table_name,
        kind: row.table_type === "VIEW" ? "view" : "table",
        searchText: `${row.table_schema} ${row.table_name} ${tableComment ?? ""}`.trim(),
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(rowCountAnalyzedAt === undefined ? {} : { rowCountAnalyzedAt }),
        ...(tableComment === undefined ? {} : { comment: tableComment }),
      });
    }

    const dataType = formatPostgresDataType(row);
    const columnComment = normalizeComment(row.column_comment);
    const defaultValue = normalizeDefaultValue(row.column_default);
    columns.push({
      id: columnMetadataId(row.table_schema, row.table_name, row.column_name),
      tableId,
      name: row.column_name,
      ordinal: row.ordinal_position,
      dataType,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      nullable: row.is_nullable === "YES",
      searchText: `${row.table_schema} ${row.table_name} ${row.column_name} ${dataType} ${columnComment ?? ""}`.trim(),
      ...(columnComment === undefined ? {} : { comment: columnComment }),
    });
  }

  for (const row of schemaObjectRows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.schema_name)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.schema_name });
    }

    const kind = postgresSchemaObjectKind(row.object_type);
    const id = schemaObjectMetadataId(kind, row);
    if (!tableMap.has(id)) {
      tableMap.set(id, {
        id,
        schemaId,
        name: row.object_name,
        kind,
        searchText: `${row.schema_name} ${row.object_name}`.trim(),
        ...(kind === "function" || kind === "procedure" ? { signature: row.signature_types ?? [] } : {}),
        ...(kind === "trigger" && row.table_name ? { tableId: tableMetadataId(row.schema_name, row.table_name) } : {}),
      } as DatabaseMetadata["objects"][number]);
    }
  }

  return {
    catalog,
    server: {
      adapterId: "postgres",
      displayName: "PostgreSQL",
      version: formatPostgresServerVersion(serverVersion),
    },
    schemas: [...schemaMap.values()],
    objects: [...tableMap.values()],
    columns,
    primaryKeys: normalizePostgresPrimaryKeys(primaryKeyRows),
    foreignKeys: normalizePostgresForeignKeys(foreignKeyRows),
    indexes: normalizePostgresIndexes(indexRows),
  };
}

function postgresDependencyEndId(
  cls: "pg_class" | "pg_proc" | "pg_trigger",
  schema: string,
  name: string,
  sub: string,
  signature: string[] | null | undefined,
  tableName: string | null | undefined,
): string | undefined {
  if (cls === "pg_class") {
    return sub === "S" ? schemaObjectMetadataId("sequence", { schema_name: schema, object_name: name, object_type: "SEQUENCE" }) : tableMetadataId(schema, name);
  }
  if (cls === "pg_proc") {
    if (!signature) return undefined;
    const kind = sub === "p" ? "procedure" : "function";
    return schemaObjectMetadataId(kind, { schema_name: schema, object_name: name, object_type: kind === "procedure" ? "PROCEDURE" : "FUNCTION", signature_types: signature });
  }
  if (!tableName) return undefined;
  return schemaObjectMetadataId("trigger", { schema_name: schema, object_name: name, object_type: "TRIGGER", table_name: tableName });
}

/**
 * Catalog edges (pg_depend & co.) plus edges parsed from PL/pgSQL / SQL routine bodies, canonicalized against the
 * collected objects: edges to uncollected objects (other schemas, materialized views, extension members) are dropped.
 */
export function normalizePostgresDependencies(
  metadata: DatabaseMetadata,
  edgeRows: PostgresDependencyRow[],
  bodyRows: PostgresRoutineBodyRow[],
): ObjectDependencyMetadata[] {
  const edges: ObjectDependencyMetadata[] = [];
  for (const row of edgeRows) {
    // Sources: views (v), tables (r, p, f), routines (f, p) and triggers; materialized views and indexes are not sources.
    if (row.src_cls === "pg_class" && !["v", "r", "p", "f"].includes(row.src_sub)) continue;
    const sourceObjectId = postgresDependencyEndId(row.src_cls, row.src_schema, row.src_name, row.src_sub, row.src_signature, row.src_table);
    const targetObjectId = postgresDependencyEndId(row.dst_cls, row.dst_schema, row.dst_name, row.dst_sub, row.dst_signature, undefined);
    if (sourceObjectId && targetObjectId) {
      edges.push({ id: dependencyId(sourceObjectId, targetObjectId), sourceObjectId, targetObjectId, origin: "catalog" });
    }
  }

  const schemaNameById = new Map(metadata.schemas.map((schema) => [schema.id, schema.name]));
  const candidates = metadata.objects
    .filter((object) => object.kind !== "trigger" && schemaNameById.has(object.schemaId))
    .map((object) => ({ id: object.id, schemaName: schemaNameById.get(object.schemaId)!, name: object.name, kind: object.kind }));
  const resolve = createReferenceResolver(candidates, "postgres");
  for (const row of bodyRows) {
    if (!row.body || !row.signature_types) continue;
    const sourceObjectId = schemaObjectMetadataId(row.object_type === "PROCEDURE" ? "procedure" : "function", row);
    for (const targetObjectId of resolve(row.body, row.schema_name, sourceObjectId)) {
      edges.push({ id: dependencyId(sourceObjectId, targetObjectId), sourceObjectId, targetObjectId, origin: "parsed" });
    }
  }
  return normalizeDependencies(edges, new Set(metadata.objects.map((object) => object.id)));
}

function normalizePostgresPrimaryKeys(rows: PostgresPrimaryKeyRow[]): DatabaseMetadata["primaryKeys"] {
  const primaryKeyMap = new Map<string, DatabaseMetadata["primaryKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = primaryKeyMetadataId(row.constraint_schema, row.constraint_name);
    const existing = primaryKeyMap.get(id);
    const columnId = columnMetadataId(row.table_schema, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    primaryKeyMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_schema, row.table_name),
      columnIds: [columnId],
      name: row.constraint_name,
    });
  }

  return [...primaryKeyMap.values()];
}

function normalizePostgresIndexes(rows: PostgresIndexRow[]): DatabaseMetadata["indexes"] {
  const indexMap = new Map<string, DatabaseMetadata["indexes"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = indexMetadataId(row.index_schema, row.index_name);
    const existing = indexMap.get(id);
    const columnId = columnMetadataId(row.table_schema, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    indexMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_schema, row.table_name),
      name: row.index_name,
      unique: row.unique,
      columnIds: [columnId],
    });
  }

  return [...indexMap.values()];
}

function normalizeRowCount(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const count = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(count) ? count : undefined;
}

function normalizeComment(value: string | null | undefined): string | undefined {
  const comment = value?.trim();
  return comment ? comment : undefined;
}

function normalizeDefaultValue(value: string | null | undefined): string | undefined {
  const defaultValue = value?.trim();
  return defaultValue ? defaultValue : undefined;
}

function normalizeOptionalInteger(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizePreviewLimit(value: number): number {
  return Math.max(1, Math.min(100, Math.trunc(value)));
}

function quotePostgresIdentifier(value: string): string {
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function formatPostgresDataType(row: PostgresMetadataRow): string {
  const length = normalizeOptionalInteger(row.character_maximum_length);
  const normalized = row.data_type.toLowerCase();
  if (length !== undefined && (normalized === "character varying" || normalized === "varchar")) {
    return `VARCHAR(${length})`;
  }

  if (length !== undefined && (normalized === "character" || normalized === "char")) {
    return `CHAR(${length})`;
  }

  return row.data_type;
}

function normalizePostgresForeignKeys(
  rows: PostgresForeignKeyRow[],
): DatabaseMetadata["foreignKeys"] {
  const foreignKeyMap = new Map<string, DatabaseMetadata["foreignKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = foreignKeyMetadataId(row.source_table_schema, row.source_table_name, row.constraint_name);
    const existing = foreignKeyMap.get(id);
    const sourceColumnId = columnMetadataId(row.source_table_schema, row.source_table_name, row.source_column_name);
    const targetColumnId = columnMetadataId(row.target_table_schema, row.target_table_name, row.target_column_name);

    if (existing) {
      existing.sourceColumnIds.push(sourceColumnId);
      existing.targetColumnIds.push(targetColumnId);
      continue;
    }

    foreignKeyMap.set(id, {
      id,
      name: row.constraint_name,
      sourceTableId: tableMetadataId(row.source_table_schema, row.source_table_name),
      sourceColumnIds: [sourceColumnId],
      targetTableId: tableMetadataId(row.target_table_schema, row.target_table_name),
      targetColumnIds: [targetColumnId],
    });
  }

  return [...foreignKeyMap.values()];
}

/** FK constraint names are unique per TABLE (not per schema) in PostgreSQL, so the id carries the source table. */
function foreignKeyMetadataId(schemaName: string, tableName: string, constraintName: string): string {
  return `fk:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(constraintName)}`;
}

function primaryKeyMetadataId(schemaName: string, constraintName: string): string {
  return `pk:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(constraintName)}`;
}

function indexMetadataId(schemaName: string, indexName: string): string {
  return `idx:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(indexName)}`;
}

function formatPostgresServerVersion(version?: string): string | undefined {
  const match = version?.match(/^PostgreSQL\s+(.+?)(?:\s+on\s+|$)/);
  return match?.[1]?.trim();
}

function tableMetadataId(schemaName: string, tableName: string): string {
  return schemaName === "public"
    ? `table:${escapeMetadataIdSegment(tableName)}`
    : `table:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}`;
}

/**
 * Routine names are only unique per identity signature (overloads) and trigger names only per table in PostgreSQL, so
 * those ids carry the signature / table: `function:s.f(integer,text)`, `trigger:s.table.name`.
 */
function schemaObjectMetadataId(
  kind: "procedure" | "function" | "sequence" | "trigger",
  row: PostgresSchemaObjectRow,
): string {
  const schema = escapeMetadataIdSegment(row.schema_name);
  const name = escapeMetadataIdSegment(row.object_name);
  if (kind === "function" || kind === "procedure") {
    if (!row.signature_types) {
      throw new Error(`PostgreSQL routine ${row.schema_name}.${row.object_name} is missing its identity signature`);
    }
    // Each complete type name is escaped on its own; the joined string is never split or rewritten afterwards.
    return `${kind}:${schema}.${name}(${row.signature_types.map(escapeMetadataIdSegment).join(",")})`;
  }
  if (kind === "trigger") {
    if (!row.table_name) {
      throw new Error(`PostgreSQL trigger ${row.schema_name}.${row.object_name} is missing its table`);
    }
    return `trigger:${schema}.${escapeMetadataIdSegment(row.table_name)}.${name}`;
  }
  return `${kind}:${schema}.${name}`;
}

function postgresSchemaObjectKind(
  objectType: PostgresSchemaObjectRow["object_type"],
): "procedure" | "function" | "sequence" | "trigger" {
  if (objectType === "SEQUENCE") {
    return "sequence";
  }
  if (objectType === "PROCEDURE") {
    return "procedure";
  }
  if (objectType === "TRIGGER") {
    return "trigger";
  }
  return "function";
}

function columnMetadataId(schemaName: string, tableName: string, columnName: string): string {
  return schemaName === "public"
    ? `column:${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(columnName)}`
    : `column:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(columnName)}`;
}

function escapeMetadataIdSegment(segment: string): string {
  if (/^[A-Za-z0-9_]+$/.test(segment)) {
    return segment;
  }

  const bytes = new TextEncoder().encode(segment);
  let escaped = "~";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    escaped += /^[A-Za-z0-9_]$/.test(char) ? char : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return escaped;
}

function toClientConfig(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): PostgresClientConfig {
  return {
    host: spec.host,
    port: spec.port,
    database: spec.database,
    user: credentials.username,
    password: credentials.password,
    ...(spec.options?.ssl === true ? { ssl: true } : {}),
    ...(ctx?.timeoutMs !== undefined && ctx.timeoutMs > 0 ? { connectionTimeoutMillis: ctx.timeoutMs } : {}),
  };
}
