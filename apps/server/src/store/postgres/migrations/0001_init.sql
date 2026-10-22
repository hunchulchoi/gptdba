-- GPTWEB-17 v1 schema. Generated from docs/decisions/gptweb-17-app-schema.md §2 plus the notes in "구현 노트(phase 1)".
-- ── 인증 ───────────────────────────────────────────────────────────────
create table users (
  id              uuid primary key default gen_random_uuid(),
  login           text not null unique check (login ~ '^[a-z0-9._-]{2,64}$'), -- 소문자로 저장해 대소문자 중복 방지
  display_name    text not null,
  password_hash   text check (password_hash is null or password_hash like '$%'), -- argon2id/scrypt PHC. null = 외부 IdP 전용
  is_system_admin boolean not null default false,
  disabled_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create table sessions (
  token_hash   bytea primary key check (octet_length(token_hash) = 32), -- 원문 토큰은 쿠키에만 있음
  user_id      uuid not null references users on delete cascade,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  ip inet, user_agent text
);
create index sessions_user_idx on sessions (user_id);
create index sessions_expires_idx on sessions (expires_at);

-- ── 연결 ───────────────────────────────────────────────────────────────
create table connections (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  adapter_id    text not null check (adapter_id ~ '^[a-z][a-z0-9_-]{1,31}$'), -- registry 확장 가능, enum 아님
  host          text not null,
  port          int  not null check (port between 1 and 65535),
  database_name text not null,                 -- Oracle은 service name
  username      text not null,                 -- 비밀 아님(표시·감사용). 열린 질문 2
  options       jsonb not null default '{}' check (jsonb_typeof(options) = 'object'), -- 비밀이 아닌 설정만
  created_by    uuid references users on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  archived_at   timestamptz
);
create unique index connections_name_uq on connections (lower(name)) where archived_at is null;

-- 봉투 암호화: 비밀 JSON({password})을 연결마다 만든 DEK로 AES-256-GCM 암호화하고, DEK는 KEK(앱 마스터 키, DB 밖)로 감싼다.
-- 평문 컬럼은 없다. AAD = connection_id이므로 다른 연결 행으로 바꿔치기하면 복호화가 실패한다.
create table connection_secrets (
  connection_id uuid primary key references connections on delete cascade,
  algorithm     text  not null default 'aes-256-gcm' check (algorithm in ('aes-256-gcm')),
  kek_id        text  not null,                                   -- SecretVault 키 식별자(로테이션용)
  wrapped_dek   bytea not null,
  nonce         bytea not null check (octet_length(nonce) = 12),
  ciphertext    bytea not null,
  auth_tag      bytea not null check (octet_length(auth_tag) = 16),
  created_at    timestamptz not null default now(),
  rotated_at    timestamptz
);
create index connection_secrets_kek_idx on connection_secrets (kek_id);

-- ── 권한 ───────────────────────────────────────────────────────────────
create table connection_permissions (
  connection_id uuid not null references connections on delete cascade,
  user_id       uuid not null references users on delete cascade,
  level         text not null check (level in ('read','collect','edit','admin')),
  can_preview   boolean not null default false,  -- 행 데이터 미리보기는 메타데이터 읽기와 별도(불변식 6)
  granted_by    uuid references users on delete set null,
  granted_at    timestamptz not null default now(),
  primary key (connection_id, user_id)
);
create index connection_permissions_user_idx on connection_permissions (user_id);

-- ── 수집 버전 ──────────────────────────────────────────────────────────
create table collections (
  id             uuid not null default gen_random_uuid() primary key,
  connection_id  uuid not null references connections on delete cascade,
  status         text not null check (status in ('pending','running','succeeded','failed')),
  requested_by   uuid references users on delete set null,
  started_at     timestamptz,
  finished_at    timestamptz,
  published_at   timestamptz,                    -- 게시 = succeeded로 바꾸는 UPDATE 1회
  pinned         boolean not null default false,
  adapter_id     text not null,
  adapter_version text, server_version text,
  catalog_key    text, catalog_name text,
  object_count int, column_count int, foreign_key_count int,
  error_code     text,
  error_message  text,                           -- describe*Error로 마스킹된 문구만
  warnings       jsonb not null default '[]' check (jsonb_typeof(warnings) = 'array'),
  created_at     timestamptz not null default now(),   -- DB가 본 행 생성 시각(started_at은 호출자가 준 값). 멈춘 running 판정에 사용
  source         text not null default 'adapter' check (source in ('adapter','import')),
  source_run_id  text,                           -- 레거시 run id(index:<profile>:<ts>)
  unique (connection_id, id),                    -- 복합 FK의 대상
  check ((status = 'succeeded') = (published_at is not null)),   -- 게시된 것만 succeeded
  check ((status in ('succeeded','failed')) = (finished_at is not null)),
  check (status <> 'failed' or error_code is not null),
  check (not pinned or status = 'succeeded')
);
-- 최신 게시본 조회(불변식 2). failed/running은 인덱스에도 조회에도 나오지 않는다.
create index collections_latest_idx on collections (connection_id, published_at desc) where status = 'succeeded';
-- 연결당 동시 수집 1개(ADR §8)
create unique index collections_one_active_uq on collections (connection_id) where status in ('pending','running');
-- failed는 제외한다: 실패한 run id로 재시도할 수 있어야 한다.
create unique index collections_source_run_uq on collections (connection_id, source_run_id)
  where source_run_id is not null and status <> 'failed';

create table collected_schemas (
  connection_id uuid not null, collection_id uuid not null,
  schema_key text not null, name text not null,
  primary key (connection_id, collection_id, schema_key),
  foreign key (connection_id, collection_id) references collections (connection_id, id) on delete cascade
);

create table schema_objects (
  connection_id uuid not null, collection_id uuid not null,
  object_key  text collate "C" not null,         -- 어댑터 domain id, 수집 간 안정. "C" = DB locale와 무관한 코드포인트 순서(keyset 페이지네이션)
  schema_key  text not null,
  kind        text not null check (kind in ('table','view','procedure','function','package','trigger','sequence')),
  name        text not null,
  comment     text,
  object_status text check (object_status in ('valid','invalid')),
  row_count   bigint check (row_count >= 0),     -- 통계 추정치. null = 미확인(GPTWEB-3)
  row_count_analyzed_at timestamptz,
  search_text text not null default '',
  details     jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  primary key (connection_id, collection_id, object_key),
  foreign key (connection_id, collection_id, schema_key)
    references collected_schemas (connection_id, collection_id, schema_key) on delete cascade,
  check (kind in ('table','view') or (row_count is null and row_count_analyzed_at is null))
);
create index schema_objects_schema_idx on schema_objects (connection_id, collection_id, schema_key, kind, object_key);

create table columns (
  connection_id uuid not null, collection_id uuid not null,
  column_key text not null, object_key text not null,
  name text not null, ordinal int not null check (ordinal >= 0),
  data_type text not null, default_value text, nullable boolean not null,
  comment text, search_text text not null default '',
  primary key (connection_id, collection_id, column_key),
  unique (connection_id, collection_id, object_key, ordinal),
  -- 복합 FK: 같은 연결·같은 수집의 객체만 가리킬 수 있다. table/view인지는 적재 검증기가 확인한다(CHECK는 다른 행을 볼 수 없음).
  foreign key (connection_id, collection_id, object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade
);

create table primary_keys (
  connection_id uuid not null, collection_id uuid not null,
  pk_key text not null, object_key text not null, name text not null,
  column_keys text[] not null check (cardinality(column_keys) > 0),
  primary key (connection_id, collection_id, pk_key),
  foreign key (connection_id, collection_id, object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade
);
create index primary_keys_object_idx on primary_keys (connection_id, collection_id, object_key);

create table foreign_keys (
  connection_id uuid not null, collection_id uuid not null,
  fk_key text not null, name text not null,
  origin text not null check (origin in ('explicit','inferred')),  -- 추론 FK도 행으로 저장, 간선 토글은 이 컬럼으로
  inference_rule text,                                              -- 예: 'suffix_id'
  source_object_key text not null, source_column_keys text[] not null,
  target_object_key text not null, target_column_keys text[] not null,
  primary key (connection_id, collection_id, fk_key),
  -- source만 FK. target은 제외 필터 때문에 수집되지 않았을 수 있다. 그런 간선과 비관계형을 가리키는 간선은 조회 시 join으로 무시한다(GPTWEB-2).
  foreign key (connection_id, collection_id, source_object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade,
  -- 대상 컬럼은 비어 있을 수 있다(비관계형 객체를 가리키는 FK는 대상 컬럼이 없음). 있으면 source와 개수가 같아야 한다.
  check (cardinality(source_column_keys) > 0
    and (cardinality(target_column_keys) = 0 or cardinality(target_column_keys) = cardinality(source_column_keys))),
  check ((origin = 'inferred') = (inference_rule is not null))
);
create index foreign_keys_source_idx on foreign_keys (connection_id, collection_id, source_object_key);
create index foreign_keys_target_idx on foreign_keys (connection_id, collection_id, target_object_key);

create table indexes (
  connection_id uuid not null, collection_id uuid not null,
  index_key text not null, object_key text not null, name text not null,
  is_unique boolean not null, column_keys text[] not null,  -- 표현식 인덱스는 빈 배열 + details
  details jsonb not null default '{}',
  primary key (connection_id, collection_id, index_key),
  foreign key (connection_id, collection_id, object_key)
    references schema_objects (connection_id, collection_id, object_key) on delete cascade
);
create index indexes_object_idx on indexes (connection_id, collection_id, object_key);

-- ── overlay (수집 FK 없음 → 재수집·보존 정책과 무관하게 유지) ─────────────
create table object_overlays (
  connection_id uuid not null references connections on delete cascade,
  object_key  text not null,
  object_kind text not null,                     -- 마지막으로 본 kind(객체가 사라져도 표시용)
  usage_status text check (usage_status in ('active','inactive','temporary')),
  usage_status_source text check (usage_status_source in ('auto','manual')),
  comment text, note text,
  tags text[] not null default '{}',
  column_refs jsonb not null default '[]' check (jsonb_typeof(column_refs) = 'array'),
  version int not null default 1 check (version >= 1),   -- 낙관적 락: update … where version = $expected
  updated_by uuid references users on delete set null,   -- null = 수집 auto
  updated_at timestamptz not null default now(),
  primary key (connection_id, object_key),
  check ((usage_status is null) = (usage_status_source is null))
);
create index object_overlays_tags_gin on object_overlays using gin (tags);

create table column_overlays (
  connection_id uuid not null references connections on delete cascade,
  column_key text not null, object_key text not null,
  comment text, note text,
  personal_info boolean not null default false, encrypted boolean not null default false,
  version int not null default 1 check (version >= 1),
  updated_by uuid references users on delete set null,
  updated_at timestamptz not null default now(),
  primary key (connection_id, column_key)
);
create index column_overlays_object_idx on column_overlays (connection_id, object_key);

create table virtual_relations (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references connections on delete cascade,
  relation_type text not null check (relation_type in ('semantic','virtual_fk')),
  source_object_key text not null, source_column_key text,
  target_object_key text not null, target_column_key text,
  label text not null, note text,
  version int not null default 1,
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (connection_id, id)
);
create unique index virtual_relations_uq on virtual_relations (connection_id, relation_type, source_object_key,
  coalesce(source_column_key,''), target_object_key, coalesce(target_column_key,''), label);
create index virtual_relations_target_idx on virtual_relations (connection_id, target_object_key);

create table overlay_history (
  id bigint generated always as identity primary key,
  connection_id uuid not null references connections on delete cascade,
  target_type text not null check (target_type in ('object','column','relation')),
  target_key text not null,                      -- object_key | column_key | relation id
  action text not null check (action in ('create','update','delete')),
  version int not null,                          -- 이 변경으로 만들어진 version
  before jsonb, after jsonb,
  actor_id uuid references users on delete set null,
  source text not null check (source in ('user','collection','import')),
  occurred_at timestamptz not null default now()
);
create index overlay_history_target_idx on overlay_history (connection_id, target_type, target_key, id desc);
-- append-only: UPDATE 금지 트리거. DELETE는 연결 cascade에서만 일어난다(앱 코드에 삭제 경로 없음).
create function overlay_history_immutable() returns trigger language plpgsql as
$$ begin raise exception 'overlay_history is append-only'; end $$;
create trigger overlay_history_no_update before update on overlay_history
  for each row execute function overlay_history_immutable();

-- ── 다중 ERD (GPTWEB-16 상태 모델) ─────────────────────────────────────
create table diagrams (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references connections on delete cascade,
  owner_id uuid not null references users on delete cascade,
  name text not null,
  visibility text not null default 'private' check (visibility in ('private','shared')),
  object_keys text[] not null default '{}' check (cardinality(object_keys) <= 500),
  include_disconnected boolean not null default true,
  expand_depth smallint not null default 0 check (expand_depth between 0 and 2),
  expand_direction text not null default 'both' check (expand_direction in ('both','in','out')),
  max_nodes int not null default 80 check (max_nodes between 1 and 500),
  edge_sources text[] not null default '{explicit,semantic}'
    check (edge_sources <@ array['explicit','inferred','semantic']),
  layout jsonb not null default '{"positions":{},"viewport":null,"expanded":{}}'
    check (jsonb_typeof(layout) = 'object'),     -- 위치는 object_key 기준. 노드 구성이 바뀌어도 유지
  version int not null default 1,                -- 정의(이름·객체·expand) 변경에만 적용
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index diagrams_list_idx on diagrams (connection_id, owner_id, updated_at desc);
create index diagrams_shared_idx on diagrams (connection_id, updated_at desc) where visibility = 'shared';
create index diagrams_objects_gin on diagrams using gin (object_keys);

-- ── 검색 ────────────────────────────────────────────────────────────────
-- 문서는 (connection, object_key)당 1개이고 최신 색인 수집으로 덮어쓴다(SearchBackend 계약).
create table search_documents (
  connection_id uuid not null, object_key text not null,
  collection_id uuid not null,
  object_kind text not null, schema_key text not null,
  name text not null, body text not null default '',          -- comment + overlay note/comment
  column_text text not null default '', tags text[] not null default '{}',
  content_hash bytea not null check (octet_length(content_hash) = 32), -- sha256(임베딩 입력 정규화 문자열)
  updated_at timestamptz not null default now(),
  primary key (connection_id, object_key),
  foreign key (connection_id, collection_id) references collections (connection_id, id) on delete cascade
);
create index search_documents_name_lower_idx on search_documents (connection_id, lower(name));     -- exact
create index search_documents_name_trgm on search_documents using gin (name gin_trgm_ops);          -- partial
create index search_documents_body_trgm on search_documents using gin (body gin_trgm_ops);
create index search_documents_columns_trgm on search_documents using gin (column_text gin_trgm_ops);
create index search_documents_tags_gin on search_documents using gin (tags);

create table embedding_models (
  id text primary key check (id ~ '^[a-z0-9._:@-]{1,100}$'),
  provider text not null, model_name text not null, model_version text not null,
  dimension int not null check (dimension between 1 and 16000),
  distance text not null check (distance in ('cosine','l2','ip')),
  status text not null default 'active' check (status in ('active','retired')),
  created_at timestamptz not null default now(),
  unique (provider, model_name, model_version),
  unique (id, dimension)                          -- embeddings가 (model, dim) 쌍을 FK로 참조
);
create table embeddings (
  connection_id uuid not null, object_key text not null,
  model_id text not null, dimension int not null,
  content_hash bytea not null,                   -- 이 벡터를 만든 입력. 문서 hash와 다르면 stale
  source_collection_id uuid,                     -- 출처 기록용(FK 없음, 보존 정책으로 지워질 수 있음)
  status text not null check (status in ('pending','ready','failed')),
  embedding vector,                              -- typmod 없음: 차원은 아래 CHECK + 모델 FK로 고정
  error_code text, attempts int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (connection_id, object_key, model_id),
  foreign key (connection_id, object_key) references search_documents on delete cascade,
  foreign key (model_id, dimension) references embedding_models (id, dimension),
  check ((status = 'ready') = (embedding is not null)),
  check (embedding is null or vector_dims(embedding) = dimension)  -- 모델과 차원이 다르면 저장 불가
);
create index embeddings_todo_idx on embeddings (model_id, status) where status <> 'ready';

-- ── 개인 즐겨찾기 (§8.1 결정 3) ──────────────────────────────────────────
-- 수집 FK 없음: 객체가 재수집으로 사라져도 남고 (connection_id, object_key)로만 식별한다.
create table user_favorites (
  user_id       uuid not null references users on delete cascade,
  connection_id uuid not null references connections on delete cascade,
  object_key    text not null,
  created_at    timestamptz not null default now(),
  primary key (user_id, connection_id, object_key)
);
create index user_favorites_connection_idx on user_favorites (connection_id, object_key);
