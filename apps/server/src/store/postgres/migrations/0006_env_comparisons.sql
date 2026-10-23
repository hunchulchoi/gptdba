-- GPTWEB-27: saved comparisons between two connections (dev / stg / prod). Visibility and edit rights are decided by
-- the service from the connection permissions; this table only stores the definition and the optimistic lock.
create table env_comparisons (
  id                   uuid primary key default gen_random_uuid(),
  name                 text not null check (char_length(name) between 1 and 200),
  base_connection_id   uuid not null references connections on delete cascade,
  target_connection_id uuid not null references connections on delete cascade,
  -- [{"base": "app_dev", "target": "app_prod"}, ...]; empty = compare schemas of the same name
  schema_map           jsonb not null default '[]' check (jsonb_typeof(schema_map) = 'array' and jsonb_array_length(schema_map) <= 100),
  options              jsonb not null default '{"includeComments":false}' check (jsonb_typeof(options) = 'object'),
  created_by           uuid references users on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  version              int not null default 1,
  check (base_connection_id <> target_connection_id)
);
create index env_comparisons_updated_idx on env_comparisons (updated_at desc, id);
create index env_comparisons_base_idx on env_comparisons (base_connection_id);
create index env_comparisons_target_idx on env_comparisons (target_connection_id);
