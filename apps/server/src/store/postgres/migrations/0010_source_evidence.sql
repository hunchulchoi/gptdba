-- GPTWEB-32: redacted source / dependency evidence per object (docs/decisions/gptweb-32-source-evidence.md §3).
-- The evidence never contains the raw source text. The key is the object id, which survives recollection;
-- collection_id only records which collection the extraction used (no foreign key: old collections are pruned).
create table source_evidence (
  connection_id     uuid not null references connections on delete cascade,
  object_id         text not null check (char_length(object_id) between 1 and 2048),
  collection_id     uuid not null,
  status            text not null check (status in ('complete', 'partial', 'truncated', 'no_source', 'unsupported', 'permission_denied', 'failed')),
  source_hash       text check (source_hash ~ '^[0-9a-f]{64}$'),
  extractor_version int not null check (extractor_version >= 1),
  evidence          jsonb not null check (jsonb_typeof(evidence) = 'object' and pg_column_size(evidence) <= 262144),
  extracted_at      timestamptz not null default now(),
  extracted_by      uuid references users on delete set null,
  primary key (connection_id, object_id)
);
