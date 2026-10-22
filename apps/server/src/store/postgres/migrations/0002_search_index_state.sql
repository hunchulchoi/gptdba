-- GPTWEB-9: which collection a connection's search index reflects, independent of document rows.
-- A collection without objects leaves no search_documents rows, so the documents alone cannot say "indexed".
-- Written by the same transaction that swaps the documents; removed with the collection (retention) so a
-- pruned marker simply triggers a re-index.
create table search_index_state (
  connection_id uuid primary key references connections on delete cascade,
  collection_id uuid not null,
  indexed_at    timestamptz not null default now(),
  foreign key (connection_id, collection_id) references collections (connection_id, id) on delete cascade
);
