-- GPTWEB-25: object-to-object dependencies (view -> table, trigger -> function, ...).
-- source uses target. Both ends are collected objects of the same collection (the repository drops other edges
-- before saving), so both are composite FKs and disappear with their objects (retention deletes the collection).
create table object_dependencies (
  connection_id uuid not null, collection_id uuid not null,
  source_object_key text collate "C" not null,
  target_object_key text collate "C" not null,
  origin text not null check (origin in ('catalog','parsed')),   -- catalog = tracked by the DB; parsed = read from definition text
  primary key (connection_id, collection_id, source_object_key, target_object_key),
  foreign key (connection_id, collection_id, source_object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade,
  foreign key (connection_id, collection_id, target_object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade,
  check (source_object_key <> target_object_key)
);
-- "who uses this object" (the primary key already serves the other direction)
create index object_dependencies_target_idx on object_dependencies (connection_id, collection_id, target_object_key);

-- null = this collection did not collect dependencies (older collection, legacy import); 0 = collected, none found.
alter table collections add column dependency_count int check (dependency_count >= 0);

-- ERD edge source "dependency": widen the diagrams CHECK (auto-named by 0001).
alter table diagrams drop constraint diagrams_edge_sources_check;
alter table diagrams add constraint diagrams_edge_sources_check
  check (edge_sources <@ array['explicit','inferred','semantic','dependency']);
