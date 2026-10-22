# GPTWEB-17 앱 저장소 스키마 설계 (PostgreSQL + pgvector + pg_trgm)

- 상태: 초안 (사용자 확정 전). 입력 자료: ADR GPTWEB-5 §3–§8, GPTWEB-1/2/3, `docs/analysis/gptweb-16-erd-ux.md`, `packages/core/src/domain/*`, `packages/core/src/ports/*`(작성 중인 버전), `src/store/postgres/migrations.ts`.
- 범위: 마이그레이션 v1 DDL, 벡터 전략, 마이그레이션 실행 방식, 포트와 테이블의 대응, 기존 JSON 가져오기. 구현은 `apps/server/src/store/postgres/`에 둔다. ADR 규칙에 따라 `packages/*`에는 넣지 않는다.

## 1. 개요

### 1.1 핵심 결정
| 항목 | 결정 | 근거 |
|---|---|---|
| 객체 식별자 | `object_key` 등 `*_key` 컬럼에 **어댑터 domain id를 그대로** 저장한다(`table:sales.orders`, `column:sales.orders.id`, `fk:…`). | core 포트·overlay·검색이 이미 이 문자열 id를 쓴다. 수집할 때마다 같은 값이 나오므로 overlay와 다이어그램이 재수집 후에도 살아남는다. 형식을 다시 정규화하면 레거시 overlay를 붙일 수 없다. |
| 메타데이터 버전 | 수집 1회마다 전체 사본을 `collection_id`로 구분해 저장한다. | 게시 원자성과 diff(GPTWEB-23)를 단순하게 만든다. 중복 제거는 측정 후 결정한다(§7). |
| 연결 격리 | 모든 자식 테이블이 `connection_id`를 포함한 **복합 FK**를 갖는다. | 다른 연결의 부모를 가리키는 행은 DB가 거부한다(불변식 1). |
| 사용자 데이터 | overlay·관계·다이어그램은 `(connection_id, object_key)`를 키로 쓰고 수집 테이블에 FK를 걸지 않는다. | 재수집이나 보존 정책으로 수집 버전이 삭제돼도 남아야 한다(불변식 4). |
| PK 타입 | API에 노출되는 엔티티는 `uuid`(`gen_random_uuid()`, PG13+ core 함수), 대량 행은 자연키 복합 PK, 이력은 `bigint identity`. | 일괄 insert 때 생성된 id를 돌려받을 필요가 없다(unnest/COPY 사용 가능). |
| 확장 | `vector`와 `pg_trgm`은 **존재 여부만 검사**한다. 생성하지 않는다. | 앱 role은 superuser가 아니다. stage에는 이미 설치돼 있다. |

### 1.2 관계 개요
```
users ─┬─< sessions
       ├─< connection_permissions >─┐
       └─(owner)─< diagrams >───────┤
                                    connections ─1:1─ connection_secrets (ciphertext만)
                                    │
     ┌──────────────────────────────┼───────────────────────────────┐
 collections (connection_id,id)     │ (connection_id, object_key) 기준, 수집 FK 없음
     ├─< collected_schemas          ├─< object_overlays ─┐
     ├─< schema_objects ─┬─< columns├─< column_overlays ─┼─> overlay_history (append-only)
     │                   ├─< primary_keys               ├─< virtual_relations ┘
     │                   ├─< foreign_keys (explicit|inferred)
     │                   └─< indexes   ├─< search_documents ─< embeddings >─ embedding_models
     └─ (v2) object_dependencies       └─< diagrams
```

### 1.3 테이블 그룹
| 그룹 | 테이블 |
|---|---|
| 인증 | `users`(비밀번호는 PHC 해시만), `sessions`(토큰 SHA-256만) |
| 권한 | `connection_permissions`(`read`<`collect`<`edit`<`admin`, `can_preview`) |
| 연결 | `connections`(spec, 비밀 아님), `connection_secrets`(봉투 암호화) |
| 수집 | `collections`, `collected_schemas`, `schema_objects`, `columns`, `primary_keys`, `foreign_keys`, `indexes`, (v2) `object_dependencies` |
| overlay | `object_overlays`, `column_overlays`, `virtual_relations`, `overlay_history` |
| ERD | `diagrams` |
| 검색 | `search_documents`, `embedding_models`, `embeddings` |
| 운영 | `schema_migrations` |

`schema_objects`의 kind별 차이를 어떻게 저장할지: 여러 DB와 kind에 공통이면서 정렬·필터에 쓰이는 값만 컬럼으로 둔다. 대상은 `kind`, `schema_key`, `name`, `comment`, `object_status`, `row_count`, `row_count_analyzed_at`이다. 나머지는 `details jsonb`에 넣는다. 예를 들면 routine 시그니처, sequence 증분, trigger 대상·이벤트, Oracle package 정보다. 이 값들은 DB마다 다르고(capability 매트릭스), 관계형으로 조회하지 않으며, nullable 컬럼을 kind 수만큼 늘리면 MariaDB가 추가될 때마다 마이그레이션이 필요해진다. 대신 kind와 컬럼이 맞는지는 CHECK로 막는다. 예: `row_count`는 table/view만 가질 수 있다.

## 2. 마이그레이션 v1 DDL

러너는 트랜잭션 안에서 `set local search_path = gptdba, <vector 스키마>, <pg_trgm 스키마>, pg_catalog`를 먼저 실행한다. 확장 스키마는 §4.2의 preflight에서 알아낸 값이다. 그래서 아래 DDL은 스키마를 붙이지 않는다. 런타임 pool도 같은 `search_path`를 써야 `<=>`와 `gin_trgm_ops`를 찾을 수 있다.

```sql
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
create unique index collections_source_run_uq on collections (connection_id, source_run_id) where source_run_id is not null;

create table collected_schemas (
  connection_id uuid not null, collection_id uuid not null,
  schema_key text not null, name text not null,
  primary key (connection_id, collection_id, schema_key),
  foreign key (connection_id, collection_id) references collections (connection_id, id) on delete cascade
);

create table schema_objects (
  connection_id uuid not null, collection_id uuid not null,
  object_key  text not null,                     -- 어댑터 domain id, 수집 간 안정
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
  check (cardinality(source_column_keys) = cardinality(target_column_keys) and cardinality(source_column_keys) > 0),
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
```

검증하는 불변식:
- **연결 격리**: 자식 FK가 모두 `(connection_id, collection_id[, object_key])`이므로 A 연결의 column이 B 연결의 객체를 가리키는 행은 FK 위반이 된다. 사용자 데이터 테이블은 `connection_id`를 PK에 포함한다. 리포지토리는 모든 쿼리를 `connection_id = $1`로 시작하고, 받은 `collectionId`도 `where connection_id = $1 and id = $2 and status = 'succeeded'`로 소속을 확인한다. RLS는 v1에서 쓰지 않는다. 앱 role이 테이블 소유자이고, 검색은 여러 연결을 한 번에 읽어야 하기 때문이다. 대신 계약 테스트로 보장한다.
- **게시 원자성**: (1) job 시작 때 `insert … status='running'`(별도 트랜잭션, 진행률 조회용). (2) 데이터를 적재하고 같은 트랜잭션에서 게시한다: `update collections set status='succeeded', finished_at=now(), published_at=clock_timestamp(), …counts where connection_id=$1 and id=$2 and status='running'`. 영향 행이 0이면 충돌이다. 같은 트랜잭션에서 `resolveCollectedTableUsage` 결과로 auto overlay와 이력도 쓴다. (3) 읽는 쪽은 `select id from collections where connection_id=$1 and status='succeeded' order by published_at desc limit 1`만 사용한다. running/failed 행의 자식 데이터는 어떤 읽기 경로에도 나오지 않는다. 실패하면 rollback하고 `status='failed', error_code` 행만 남긴다. 이전 게시본은 그대로 최신으로 남는다. 대량 수집을 여러 트랜잭션으로 나눠 적재해도 status 게이트 덕분에 안전하다.
- **보존**: 정리 잡이 pinned가 아닌 succeeded 중 최근 30개(§8.1) 밖의 것을 지운다. 최신 게시본은 절대 지우지 않는다. failed는 7일 뒤 삭제한다. 삭제는 cascade로 처리하고, 한 번에 수집 1개씩 한산한 시간에 실행한다.

## 3. 벡터 전략

### 3.1 모델·차원 혼합 방지 (3단계)
1. **저장 단계**: `(model_id, dimension)` 복합 FK와 `vector_dims(embedding) = dimension` CHECK로 모델 선언과 다른 차원은 저장할 수 없다. CHECK 안에서는 서브쿼리를 쓸 수 없기 때문에 `dimension`을 일부러 중복 저장한다.
2. **질의 단계**: `SearchBackend` 구현의 semantic 쿼리는 항상 `e.model_id = $model`을 바인딩한다. `$model`은 서버 설정의 활성 모델이다. 요청 입력에서는 받지 않는다. 질의 벡터는 `vector_dims($q) = embedding_models.dimension`인지 먼저 확인하고, 다르면 실패시킨다. pgvector도 차원이 다르면 오류를 내지만, 차원이 같은 다른 모델끼리는 조용히 섞이므로 model 필터는 반드시 있어야 한다.
3. **신선도**: `e.content_hash = d.content_hash`인 행만 후보로 쓴다. 문서 내용이 바뀌었는데 재임베딩 전인 벡터는 자동으로 빠진다. 한 객체에 여러 모델 벡터를 둘 수 있으므로(PK에 model_id 포함) 모델 교체 중에도 기존 모델로 계속 검색할 수 있다.

```sql
select d.connection_id, d.object_key, d.collection_id, d.object_kind, e.embedding <=> $1 as distance
from embeddings e join search_documents d using (connection_id, object_key)
where e.connection_id = any($2) and e.model_id = $3 and e.status = 'ready'
  and e.content_hash = d.content_hash and ($4::text[] is null or d.object_kind = any($4))
order by distance limit $5;   -- 권한 scope는 후보 생성 단계에서 적용(SearchScope)
```

### 3.2 인덱스 선택: v1은 **인덱스 없이 exact scan**으로 시작하고 측정 후 결정
- `vector` 컬럼에 typmod가 없으므로 ANN 인덱스는 모델별 **표현식 + 부분 인덱스**로만 만들 수 있다. 예: `create index … using hnsw ((embedding::vector(1024)) vector_cosine_ops) where model_id = 'x'`. 쿼리도 `order by embedding::vector(1024) <=> $1`처럼 같은 식을 써야 하므로 리포지토리가 모델 차원으로 SQL을 만든다. 2000차원을 넘으면 `halfvec`로 cast한다(HNSW 한도).
- 측정 계획(GPTWEB-18/19):

| 축 | 값 |
|---|---|
| 데이터 크기 | 연결당 객체 1k / 10k / 50k, 전체 100k / 1M |
| 필터 | 연결 1개, 권한 연결 5개, + kind 필터(table/view만) |
| 후보 | exact(seq/bitmap + sort), HNSW(m=16, ef_search 40/100, pgvector ≥0.8이면 `hnsw.iterative_scan`), IVFFlat(lists=√N, probes 1/10) |
| 지표 | p50/p95 지연, exact 대비 recall@10, 필터 적용 후 결과 부족률, 빌드 시간·크기, 재수집 후 upsert 비용 |

- 결정 규칙(제안): 필터 적용 후 후보가 약 5만 이하이고 p95가 150ms 이하이면 exact를 유지한다. 넘으면 HNSW + iterative scan을 쓴다. 필터 선택도가 높아 결과 부족이 생기면 연결별 부분 인덱스를 검토한다. IVFFlat은 재학습 부담 때문에 마지막 후보로 둔다.

### 3.3 임베딩이 없을 때
- 활성 모델이 없거나, 프로바이더 장애이거나, 해당 scope의 ready 비율이 0이면 `SearchService`가 semantic 모드를 빼고 exact/partial 결과만 돌려준다. 응답에는 `degraded: "semantic_unavailable"`을 넣는다.
- 일부만 ready인 경우: 있는 벡터로만 검색한다. 상태 API에 커버리지(ready/total)를 노출한다.
- 임베딩 워커는 `embeddings_todo_idx`를 polling하면서 `content_hash`가 바뀐 문서를 pending으로 upsert한다. 실패는 `attempts`·`error_code`로 기록하고 backoff한다.

## 4. 마이그레이션 실행 방식

### 4.1 원칙
- **forward-only, 번호 순서대로**: `apps/server/src/store/postgres/migrations/0001_init.sql` … 형태로 둔다. `schema_migrations(version int pk, name, checksum bytea, applied_at, duration_ms, app_version)`에 checksum을 기록하고, 이미 적용된 파일이 바뀌면 실행을 거부한다.
- 파일마다 트랜잭션 하나. `create index concurrently`처럼 트랜잭션 밖에서만 되는 작업은 파일 머리에 `-- gptdba:no-transaction` 표시를 하고 단독 파일로 분리한다.
- 동시성: 기존 패턴을 그대로 쓴다. `set local lock_timeout='10s'`, `statement_timeout`(기본 60s, 대형 backfill 파일은 파일별로 덮어씀), `pg_advisory_xact_lock(hashtext('gptdba:migration:'||schema))`. no-transaction 파일은 session advisory lock을 쓰고 finally에서 unlock한다.
- 실행 시점: 배포 단계에서 `npm run migrate -w @gptdba/server`를 실행한다. 서버 부팅 때는 `max(version)`이 코드의 기대 버전과 같은지만 확인하고, 다르면 503으로 시작을 거부한다. 개발 환경만 `--migrate-on-start`를 허용한다.

### 4.2 Preflight (DDL 전에 실행, 실패하면 아무것도 바꾸지 않음)
1. `server_version_num >= 140000`(제안 하한).
2. `select extname, extversion, extnamespace::regnamespace from pg_extension where extname in ('vector','pg_trgm')`. 없으면 `MigrationPreflightError`를 낸다. 메시지 예: `"확장 'vector'가 데이터베이스 <db>에 없습니다. 앱 계정은 확장을 만들 수 없습니다. DB 관리자가 CREATE EXTENSION vector; 를 실행한 뒤 다시 시도하세요."` 연결 문자열·사용자는 마스킹한다. **`create extension`은 절대 실행하지 않는다.**
3. `vector >= 0.5.0`을 요구한다(HNSW·vector_dims). 0.8 미만이면 경고만 한다(iterative scan 없음).
4. 앱 스키마가 없으면 `has_database_privilege(current_user, current_database(), 'CREATE')`, 있으면 소유 여부를 확인한다. 확장 스키마에 대해서는 `usage` 권한을 확인한다.
5. 확장 스키마 이름으로 `search_path`를 구성한다(§2 머리말).

### 4.3 rollback·복구
- **down 마이그레이션은 만들지 않는다.** PostgreSQL DDL은 트랜잭션이라 실패한 마이그레이션은 자동으로 이전 버전 상태로 남는다. 커밋 후 발견된 논리 오류는 새 번호의 forward-fix로 고친다. down 스크립트는 데이터를 지우는 경우가 많고 실제로 실행해 볼 일이 거의 없어서, 막상 필요할 때 믿을 수 없다.
- 호환성: expand → 배포 → contract 순서로 진행해, 바로 이전 서버 버전이 새 스키마에서도 동작하게 한다. 컬럼 삭제와 이름 변경은 다음 릴리스로 미룬다.
- 백업: 마이그레이션 직전 `pg_dump -Fc -n gptdba`(앱 role로 가능)를 runbook에 필수 단계로 둔다.
- **복구 리허설**(완료 조건): stage에서 덤프 → 임시 DB/스키마로 `pg_restore` → `schema_migrations` 버전과 행 수 확인 → 서버를 붙여 헬스·조회 smoke test. 절차와 결과를 `docs/`에 기록한다.

### 4.4 테스트 (`GPTDBA_TEST_DATABASE_URL`이 있을 때만 실행)
- 실행마다 `gptdba_test_<hex>` 스키마를 만들고 끝나면 `drop schema … cascade`한다. 확장은 DB 단위라 이미 있다고 가정하고, preflight가 실패하면 테스트를 skip 대신 fail로 보고한다.
- 마이그레이션: 빈 스키마 → 최신 / 재실행해도 결과 동일 / 마이그레이션 2개를 동시에 실행하면 직렬화 / 중간 statement를 일부러 실패시키면 버전·테이블이 그대로 / checksum 변조 거부 / 확장 누락(가짜 이름 주입) 시 오류 메시지.
- 불변식: 다른 연결의 collection을 참조하면 FK 오류 / running 2개 생성 시 unique 오류 / failed 수집은 최신 조회에 안 나옴 / 게시 중 오류가 나면 이전 최신 유지 / 차원이 다른 벡터 insert 시 CHECK 오류 / model 필터 누락 쿼리를 막는 API 형태 / overlay version 불일치 시 409 / history UPDATE 거부 / 보존 정책(11번째 삭제, pinned 유지).
- core `testing/`의 `MetadataRepository`·`OverlayRepository`·`SearchBackend` 계약 테스트를 Postgres 구현에도 그대로 실행한다.

## 5. 포트와 테이블의 대응

| 포트 메서드 | 읽기/쓰기 테이블 | 핵심 쿼리 |
|---|---|---|
| `listCollections` / `getLatestCollection` | collections | `connection_id=$1 and status='succeeded' order by published_at desc` (`collections_latest_idx`) |
| `saveCollection` | collections, collected_schemas, schema_objects, columns, primary_keys, foreign_keys(+inferred), indexes, object_overlays(auto), overlay_history | unnest 배치 insert(약 5k행) → 게시 UPDATE, 한 트랜잭션 |
| `listSchemas` | collected_schemas | collection 확인 후 `order by name` |
| `listSchemaObjects` / `listRelationalObjects` | schema_objects | keyset: `… and collection_id=$2 [and schema_key=$3] [and kind = any($4)] and object_key > $cursor order by object_key limit $n+1`. cursor = base64(collectionId, lastKey)라 페이지 사이에 버전이 바뀌지 않음 |
| `getSchemaObject` / `getRelationalObject` | schema_objects | PK 조회. relational 버전은 `kind in ('table','view')` |
| `getColumns` / `getPrimaryKeys` / `getIndexes` | columns, primary_keys, indexes | `object_key = any($ids)` + table/view join(비관계형이면 빈 결과) |
| `getForeignKeys` / `getKeyColumns` | foreign_keys ⋈ schema_objects(target) | target이 같은 수집의 table/view일 때만 |
| `getNeighborhood` / diagram graph | foreign_keys, schema_objects, virtual_relations | **앱에서 hop마다 배치 쿼리**: frontier `= any($keys)`로 source/target 인덱스를 각각 조회하고 방향·origin·max_nodes를 앱에서 적용. depth ≤ 2라 왕복 3회 이하. 재귀 CTE는 노드 상한과 중복 제거 제어가 어려워 쓰지 않음 |
| `getSchemaGraph` | 위와 같음 | `schema_key=$3`의 table/view 전체 + 그 사이의 간선. 명시 FK와 추론 FK를 함께 쓰되 origin 컬럼으로 구분(GPTWEB-16의 오해 해소) |
| `OverlayRepository.*` | object_overlays, column_overlays, virtual_relations, overlay_history | `insert … on conflict do nothing`(expected null) 또는 `update … set version=version+1 where … and version=$exp returning *`. 0행이면 VersionConflictError. 이력 insert는 같은 트랜잭션 |
| `DiagramRepository` | diagrams | 정의는 version 락. 레이아웃은 `layout = jsonb_set(layout,'{positions}', (layout->'positions') \|\| $delta)`로 병합 저장(노드 단위 last-writer-wins, 디바운스 저장끼리 충돌 없음) |
| `SearchBackend.index/remove` | search_documents, embeddings(pending) | `(connection_id, object_key)` upsert. 최신 수집에 없는 key는 삭제 |
| `SearchBackend.search` | search_documents, embeddings, object_overlays(tags) | exact: `lower(name)=lower($q)`. partial: `name % $q or name ilike '%'\|\|$q\|\|'%'`(trgm GIN) + `similarity` 점수. semantic: §3.1. 셋 다 `connection_id = any($scope)`부터 적용 |
| `AuthProvider` / `PermissionService` | users, sessions, connection_permissions | `sessions.token_hash = sha256($cookie) and revoked_at is null and expires_at > now()` |
| `SecretVault` | connection_secrets | 복호화는 수집·테스트 시점에만, 메모리에서만 |

## 6. 기존 JSON 가져오기 (일회성 도구)
- `apps/server`에 CLI를 둔다: `gptdba import --map profiles.json [--dry-run]`. `profiles.json`은 `{ profileId → connectionId }` 매핑이다. 연결은 관리자가 웹에서 먼저 만들고 비밀번호도 다시 입력한다. VS Code SecretStorage의 비밀은 가져오지 않는다.
- 스냅샷: `<root>/profiles/<encoded>/metadata.json`과 임시 Postgres `metadata_snapshots`를 읽어 `normalizeDatabaseMetadata`로 정규화한다. 그다음 `saveCollection`을 같은 경로로 호출한다(`source='import'`, `source_run_id`=레거시 run id, `adapter_version='legacy'`). `collections_source_run_uq` 덕분에 다시 실행해도 중복되지 않는다.
- overlay: `table-metadata-overlays.jsonl`과 레거시 `semantic-overlays.json`. 파싱 규칙(`recordsToOverlay`, `inferUsageStatusSource`)은 동결된 확장에서 읽기 전용으로 복사한다.
  - `object`/`table` 레코드 → `object_overlays`, `column` → `column_overlays`, `virtualForeignKey`/semantic → `virtual_relations`
  - `version=1`, history `source='import'`, `actor_id`=실행 관리자
  - 이미 있는 행은 덮어쓰지 않고 충돌 보고서에 기록한다
- 키 호환성: 레거시 id는 같은 어댑터 id 함수가 만든 값이므로 그대로 `object_key`가 된다. 가져온 뒤 "최신 수집에 없는 overlay key 수"를 보고서로 출력한다.
- **PostgreSQL id 형식 변경(GPTWEB-35)**: 레거시 JSON의 `fk:s.c`, `trigger:s.n`, `function|procedure:s.n` 키는 새 형식(`fk:s.t.c`, `trigger:s.t.n`, `function:s.n(types)`)과 다르다. 가져오기 도구는 모든 `object_key`를 `migrateLegacyPostgresObjectKey`(`packages/adapters`)로 변환해야 한다. 결과가 `ambiguous`/`missing`이면 충돌 보고서에 기록한다. 자세한 내용은 `gptweb-35-postgres-object-ids.md`.
- export: 같은 JSON 형식으로 연결 단위 덤프를 만든다(백업·이전용, 앱이 읽는 경로는 아님).

## 7. 위험과 후속
- **object_key 유일성(GPTWEB-35에서 해결)**: 아래는 해결 전 상태 기록이다. PostgreSQL 함수 오버로드는 `function:schema.name`으로 같은 key가 나온다. 트리거 이름은 테이블 단위로만 유일하다. 둘 다 PK 위반으로 **수집 실패**를 일으킬 수 있다. 어댑터 id에 시그니처나 대상 테이블을 넣도록 GPTWEB-20/21에서 확인하고, id 형식은 계약 테스트로 고정해야 한다. 형식을 바꾸면 overlay·diagram·search의 key를 바꾸는 데이터 마이그레이션이 필요하다. PostgreSQL `public` 스키마에서 schema를 생략하는 기존 규칙도 그대로 유지해야 한다.
- 용량: 연결 10개 × 컬럼 30만 × 보존 10개면 columns가 3천만 행이다. 1천만 행을 넘으면 `connection_id` 해시 파티셔닝이나 수집 간 중복 제거(content-addressed)를 v2에서 검토한다.
- `object_dependencies`(GPTWEB-25)는 v2에서 `(connection_id, collection_id, from_object_key, to_object_key, dependency_type)` + source FK로 추가한다(foreign_keys와 같은 패턴).
- 포트 차이: core `saveCollection`은 호출자가 run id를 넘기지만, 이 설계는 서버가 uuid를 만든다. 포트 문서를 "id는 서버 생성, 레거시 id는 sourceRunId"로 고쳐야 한다.
- DDL·미리보기 감사 로그(GPTWEB-14/31)는 이 설계 범위 밖이다.

## 8. 열린 질문 (권장 기본값)
1. stage의 PostgreSQL·pgvector 버전은? → 기본값 PG ≥ 14, vector ≥ 0.5 필수, 0.8 권장. 실제 값을 알려 주면 preflight 하한을 확정한다.
2. 원본 DB username을 평문 컬럼에 둬도 되는가? → 기본값: 평문 표시. password만 암호화.
3. `favorite`은 팀 공용인가 개인용인가? → 기본값: 개인용 `user_favorites`(v2). 가져오기에서는 실행자 소유로 옮긴다.
4. 연결 삭제 방식은? → 기본값: `archived_at` 소프트 삭제. 영구 삭제(cascade)는 시스템 관리자만.
5. 보존 N=10과 failed 7일 → 기본값 유지. 용량 측정 후 조정.
6. 마이그레이션 실행 시점 → 기본값: 배포 단계의 별도 명령 + 부팅 시 버전 확인.
7. 앱 스키마 이름 → 기본값 `gptdba`(설정 가능). 확장 스키마는 자동으로 찾는다.
8. overlay 이력 보존 기간 → 기본값: 무기한(append-only).

### 8.1 결정 (2026-10-22 사용자 확정)
| 질문 | 결정 |
|---|---|
| 1. PG·pgvector 하한 | PG ≥ 14, vector ≥ 0.5 필수, 0.8 권장. stage 실측 PG 18.6 / vector 0.8.7 / pg_trgm 1.6 |
| 2. 원본 DB username | 평문 저장(표시·감사용), password만 봉투 암호화 |
| 3. favorite | 개인용 `user_favorites` |
| 4. 연결 삭제 | `archived_at` 보관 처리, 영구 삭제는 시스템 관리자만 |
| 5. 보존 | **succeeded 최근 30개** + pinned, failed 7일. 용량 측정 후 조정(30개면 §7 용량 추정의 3배 → 파티셔닝·중복 제거 검토 시점이 앞당겨질 수 있음) |
| 6. 마이그레이션 시점 | 배포 단계 별도 명령 + 부팅 시 버전 확인 |
| 7. 앱 스키마 | `gptdba` (설정 가능) |
| 8. overlay 이력 | 무기한(append-only) |


## 9. 구현 노트 (phase 1)

phase 1 범위: 마이그레이션 러너, v1 DDL 전체, `PostgresMetadataRepository`, 계약·불변식 테스트. overlay/diagram/search/auth 리포지토리는 phase 2 이후이며 테이블만 먼저 만든다.

### 9.1 파일
- `apps/server/src/store/postgres/migrate.ts` 러너·preflight·로더, `migrateCli.ts` CLI, `migrations/0001_init.sql`
- `postgresMetadataRepository.ts`, `retention.ts`(`pruneCollections`), `schemaVersionCheck.ts`(부팅 버전 확인)
- `apps/server/scripts/copy-migrations.mjs`: `tsc`는 `.sql`을 복사하지 않으므로 `build`가 `dist/store/postgres/migrations`로 복사한다. 로더는 `__dirname/migrations`를 읽는다(src와 dist 모두 동작).

### 9.2 실행 방법
```bash
# 배포 단계 (DATABASE_URL 필수, GPTDBA_SCHEMA 선택, 기본 gptdba)
npm run migrate -w @gptdba/server
# 개발 편의: 서버 시작 때 마이그레이션 (production에서는 거부)
tsx src/main.ts --migrate-on-start
# DB 통합 테스트: GPTDBA_TEST_DATABASE_URL이 있으면 gptdba_test_<hex> 스키마를 만들고 끝나면 DROP CASCADE
GPTDBA_TEST_DATABASE_URL="$DATABASE_URL" npm run test:workspaces
```
- 실패 시 CLI는 `MigrationPreflightError`/체크섬/설정 오류의 안전한 문구만 출력하고, 그 밖의 오류는 코드만 출력한다(연결 문자열·드라이버 문구 비노출).
- 파일 머리의 지시어: `-- gptdba:no-transaction`(세션 advisory lock, 파일은 문장 1개), `-- gptdba:statement-timeout=600s`.
- 서버 부팅: `schemaVersionCheck`가 `{expected,current,ok}`를 계산한다. `/api/v1/health`는 항상 응답하고(뒤처지면 503 + `status: "degraded"` + `schema`), 나머지 `/api/*`는 503 `SCHEMA_OUTDATED`다. ok 결과만 5초 캐시한다.

### 9.3 설계 대비 변경
| 항목 | 변경 | 이유 |
|---|---|---|
| `schema_objects.object_key` | `collate "C"` | keyset 페이지네이션 순서를 DB locale과 무관하게 코드포인트 순으로 고정(in-memory와 동일). |
| `collections.created_at` 추가 | `timestamptz default now()` | `started_at`은 호출자가 준 값이라 멈춘 running 판정에 쓸 수 없다. |
| `collections_source_run_uq` | `where source_run_id is not null and status <> 'failed'` | 실패한 run id로 재시도하거나 레거시 가져오기를 다시 실행할 수 있어야 한다. |
| `foreign_keys` CHECK | 대상 컬럼은 비어 있거나(비관계형 대상) source와 개수가 같아야 함 | core 계약이 시퀀스를 가리키는 FK(대상 컬럼 없음)를 저장하고 무시하도록 요구한다. |
| `user_favorites` 추가 | PK `(user_id, connection_id, object_key)`, 수집 FK 없음 | §8.1 결정 3. |
| 부팅 확인 | `current >= expected`면 ok (설계는 "같음") | expand → 배포 순서에서 이전 서버가 확장된 스키마에서 재시작해도 죽지 않게 한다. 러너는 반대로 DB가 코드보다 앞서면 거부한다. |
| 적재 방식 | `jsonb_to_recordset` 한 번(테이블당 1문장) | `unnest`는 `text[][]`(컬럼 키 배열)를 가변 길이로 못 넘긴다. 1,500 객체/4,500 컬럼 적재가 40문장 미만. |
| `catalogId` | 컬렉션의 `catalog_key` 하나만 저장 | 어댑터는 카탈로그 하나만 낸다. 스키마별 카탈로그가 필요해지면 `collected_schemas`에 컬럼을 추가한다. |

### 9.4 포트·계약 변경 (packages/core)
- `CollectionRun.sourceRunId?`와 `saveCollection` 문서: 서버가 collection id를 만들고 호출자의 run id는 `sourceRunId`로 보관한다(§7 "포트 차이"). in-memory는 run id를 그대로 id로 쓴다. 호출자는 반환된 `id`를 써야 한다.
- 계약 하니스에 `connectionId(label)` 추가(Postgres는 `connections` 행이 있어야 한다), 컬렉션 id는 `saveCollection` 반환값 사용, 객체는 id 코드포인트 순서, 커서는 컬렉션에 바인딩됨(커서만 주면 그 컬렉션에서 계속, 다른 `collectionId`와 함께 주면 `INVALID_ARGUMENT`). in-memory를 같은 규칙으로 맞췄다.
- `inferSchemaForeignKeys`를 `domain/inferForeignKeys.ts`로 옮겨 export(in-memory와 Postgres가 같은 추론 규칙을 쓴다). Postgres는 FK가 없는 스키마에 대해 저장 시점에 `origin='inferred'` 행으로 만들고, `getSchemaGraph`만 읽는다.
- `HealthResponse.schema?: HealthSchemaStatus`.

### 9.5 동작 규칙
- **orphan 행**: `objects`에 없는 객체를 가리키는 column/pk/index/FK(source)는 복합 FK 때문에 저장할 수 없다. 저장 시 제외하고 수집 `warnings`에 개수를 남긴다(계약: 보이지 않아야 함).
- **저장 흐름**: ① `running` 행 insert(별도 트랜잭션; 연결당 1개, 충돌 시 `VERSION_CONFLICT`) ② 한 트랜잭션에서 적재 + 게시 UPDATE ③ 실패 시 rollback 후 `failed`(error_code만, 드라이버 문구 없음)로 표시하고 `QUERY_FAILED`를 던진다. 이전 최신은 그대로다.
- **페이지**: 기본 500, 최대 5,000(초과는 상한으로 조정). 커서는 `{collectionId, lastKey}`의 base64url.
- **보존**: `pruneCollections(connectionId)` = non-pinned succeeded 최근 30개 + pinned 유지(최신은 항상 유지, `keepSucceeded >= 1`), failed 7일 초과 삭제, 6시간 넘게 멈춘 running은 `ABANDONED`로 실패 처리. 수집 1개씩 삭제. 스케줄러에 연결하는 일은 phase 2.

### 9.6 위험·후속
- `search_documents.collection_id`는 `on delete cascade`다. 색인이 최신보다 30개 넘게 뒤처진 수집을 가리키면 보존 정리가 문서를 지운다. SearchBackend 구현(GPTWEB-18)에서 문서를 최신 수집으로 갱신하는 시점을 정해야 한다.
- 컬럼 수가 많은 수집은 JSON 파라미터가 수십 MB가 된다(5만 컬럼 ≈ 15MB). 더 커지면 COPY나 배치 분할을 검토한다.
- 테스트는 원격 stage DB에서 왕복 지연의 영향을 받는다(계약 20개 ≈ 17초).
- 남은 일(phase 2): OverlayRepository(버전 락·history·auto overlay), DiagramRepository, SearchBackend(pg_trgm/pgvector), 인증·권한 리포지토리, SecretVault, 수집 job 러너와 보존 스케줄러, JSON 가져오기 CLI, 복구 리허설 문서(§4.3).

### 9.7 교차 리뷰 반영
- **search_path**: `pg_catalog`를 목록에 쓰지 않는다. 목록에 없으면 PostgreSQL이 항상 맨 앞에서 암묵적으로 검색하므로 내장 함수·연산자는 가로챌 수 없고, 비한정 `CREATE`는 계속 앱 스키마에 만들어진다(`pg_catalog`를 명시적으로 맨 앞에 두면 CREATE 대상이 pg_catalog가 되어 실패한다). 순서는 `pg_catalog`(암묵) → 앱 스키마 → 확장 스키마다. 런타임 풀은 `createApplicationPool`로 같은 값을 `-c search_path`로 받는다. 확장 스키마에 PUBLIC 또는 앱 계정이 CREATE 권한을 가지면 preflight가 경고한다(거부하지는 않음: PG14의 기본 `public`이 이 경우다). 확장 연산자/opclass의 스키마 한정은 하지 않았다(확장 스키마가 설치마다 다름).
- **저장 흐름**: 연결을 먼저 확보하고(실패 시 예약 없음), 예약·적재·실패 기록을 모두 같은 클라이언트로 한다(풀 크기 1에서도 교착 없음).
- **읽기**: 다중 문장 읽기는 한 연결의 `REPEATABLE READ READ ONLY` 트랜잭션에서 실행한다(보존 정리와 동시에 돌아도 부분 그래프가 없다).
- **스키마 버전 확인**: 연결 확보와 질의를 한 데드라인(기본 3초)으로 묶고, 초과한 연결은 풀로 돌려보내지 않고 파기한다. 서버는 별도로 데드라인을 걸고 진행 중인 확인 하나를 공유한다. 시간 초과는 `schema.error = "TIMEOUT"`, API는 503 `TIMEOUT`이다.


## 10. 구현 노트 (phase 2)

범위: OverlayRepository 완성, DiagramRepository, 즐겨찾기, 수집 게시 시 auto overlay, 레거시 JSON 가져오기 CLI, 백업·복구 리허설. 인증·권한·SecretVault(GPTWEB-6), 검색 색인(GPTWEB-18/19)은 제외.

### 10.1 파일
- core 포트: `ports/overlayRepository.ts`(확장), `ports/diagramRepository.ts`, `ports/favoriteRepository.ts`
- core 도메인: `domain/overlayMerge.ts`(put 병합 규칙·이력 스냅샷·관계 식별자, 모든 백엔드 공용), `domain/diagram.ts`(정의 검증·layout 패치), `domain/collectionOverlays.ts`(`planCollectedUsageOverlays`)
- core testing: `describeOverlayRepositoryContract`, `describeDiagramRepositoryContract`, `InMemoryOverlayRepository`, `InMemoryDiagramRepository`
- server: `store/postgres/{postgresOverlayRepository,postgresDiagramRepository,postgresFavoriteRepository,overlayStore,pgSupport}.ts`, `import/{legacyReader,legacyImporter,importCli}.ts`, `scripts/rehearse-backup-restore.ts`
- 문서: `docs/runbooks/backup-restore.md`

### 10.2 OverlayRepository 규칙
- 쓰기는 `expectedVersion`(`null` = 없어야 함). 불일치는 `VersionConflictError(resource, expected, actual)`, 없는 레코드 삭제는 `NotFoundError`. 변경마다 이력 1건을 같은 트랜잭션에서 남긴다. 거부된 쓰기는 이력을 남기지 않는다.
- `put*`은 병합이다. `undefined`는 유지, `""`는 comment/note 해제, `tags`/`columns`는 통째로 교체(tags는 trim·중복 제거). `usageStatus`를 바꾸면 `usageStatusSource`는 `manual`, 같은 값이면 기존 출처 유지, 수집은 명시적으로 `auto`.
- `favorite`은 overlay에 저장하지 않는다(`InvalidArgumentError`). 개인용 `user_favorites`를 쓴다.
- 컬럼 overlay는 소속 객체 id(`options.objectId`)가 필수다(컬럼 id를 안정적으로 파싱할 수 없고 `column_overlays.object_key`가 NOT NULL).
- 관계는 `(type, 양 끝 객체·컬럼, label)`이 유일하다. 컬럼이 없는 쪽은 서로 같은 것으로 본다. 중복은 `VersionConflictError(expected null)`. 수정은 label/note만 가능하다. 가져오기용으로 `options.id`(uuid)를 받는다.
- 삭제 뒤 같은 key를 다시 만들면 version이 1부터 다시 시작한다. 이력의 delete 항목은 삭제된 version을 가진다.
- 이력: `before`/`after`는 타임스탬프 없는 스냅샷(`overlayMerge.ts`의 `objectSnapshot` 등)이고, 최신순, `limit`(기본 100, 최대 1000)·`beforeId` 페이지. `actor = { source: user|collection|import, userId? }`.
- PostgreSQL: 행을 `for update`로 잠근 뒤 버전 확인 → 병합 → 쓰기 → 이력. 같은 expectedVersion으로 동시에 쓰면 하나만 성공한다(테스트). actor/owner가 없는 사용자면 `InvalidArgumentError`로 전체가 롤백된다.

### 10.3 DiagramRepository 규칙
- 보이는 범위: 소유자의 것 + `shared`. 남의 private은 없는 것과 같다(`undefined`). 정의 수정·layout 저장·삭제는 소유자만 가능하고 그 외는 `NotFoundError`다. 공유 다이어그램을 다른 사람이 편집하게 할지는 GPTWEB-6 권한 모델에서 정한다.
- 정의(이름·객체·expand·visibility)는 version 락. layout은 version 검사 없이 병합한다: positions/expanded는 노드 단위 last-writer-wins, `null`은 삭제, viewport는 주어졌을 때 교체. PostgreSQL은 한 UPDATE 안에서 `positions - $removed || $set`(jsonb)로 처리하므로 서로 다른 노드의 동시 저장이 모두 살아남는다(테스트: 8개 동시).
- 검증(`normalizeDiagramDefinition`)은 DB CHECK와 같은 규칙이다: 이름 비어 있지 않음, 객체 ≤ 500, depth 0–2, maxNodes 1–500, edgeSources 부분집합.

### 10.4 수집 게시와 auto overlay
- `saveCollection`은 적재 뒤 게시 UPDATE 직전에 `applyCollectedUsageOverlays`를 호출한다(같은 트랜잭션). 대상은 `rowCount`가 있는 table/view. 규칙은 `resolveCollectedTableUsage`(GPTWEB-3)를 그대로 쓰고, 저장된 상태가 이미 같으면 쓰지 않는다(재수집이 버전·이력을 늘리지 않는다).
- 문장 수는 객체 수와 무관하다: 기존 행 `select … for update` 1회 + 생성 insert 1회 + 갱신 update 1회(이력은 각 문장의 CTE로 같이 기록). 테스트가 10개와 300개에서 문장 수가 같음을 확인한다.
- 이력은 `source='collection'`, actor 없음. 게시 실패(`beforePublish` 예외)는 overlay·이력 모두 롤백된다.
- `CollectionRun.source = 'import'`이면 auto overlay를 만들지 않는다(레거시 overlay를 importer가 따로 가져오므로). 이때 `collections.source='import'`, `adapter_version='legacy'`.

### 10.5 레거시 가져오기
```bash
npm run import:legacy -w @gptdba/server -- --map map.json [--root /path/to/.gptdba] [--dry-run] [--favorites-user <uuid>]
```
- `DATABASE_URL`(필수), `GPTDBA_SCHEMA`(선택)은 환경에서 읽는다. 출력은 JSON 보고서이고 연결 문자열·비밀번호는 출력하지 않는다. 일부 프로필이 실패하면 종료 코드 1(나머지는 계속 처리).
- 프로필당: 스냅샷(`profiles/<인코딩>/metadata.json`, 없으면 run id가 그 프로필의 것인 루트 `metadata.json`) → `saveCollection(source: import)`, run id = 레거시 run id(`collections_source_run_uq`로 멱등). 이어서 overlay(`table-metadata-overlays.jsonl`, 없을 때만 `semantic-overlays.json`; 확장과 같은 우선순위)를 객체·컬럼 overlay와 `semantic` 관계로 가져온다. 모두 이력 `source='import'`.
- 이미 있는 행은 덮어쓰지 않는다. 내용이 같으면 `unchanged`(재실행), 다르면 `conflicts`에 기록한다.
- PostgreSQL 스냅샷이면 모든 key를 `migrateLegacyPostgresObjectKey`로 변환한다. `keys`는 서로 다른 레거시 key 기준으로 unchanged/migrated/ambiguous/missing/unverified를 센다. ambiguous는 가져오지 않고 후보와 함께 보고한다. missing은 원래 key로 가져오고(overlay는 객체보다 오래 산다) 보고서에 나열한다. 컬럼 overlay의 소속 테이블은 스냅샷의 컬럼에서 찾고, 없으면 id에서 유도한다(경고).
- 즐겨찾기는 `--favorites-user`가 있을 때만 그 사용자 소유로 옮기고, 없으면 `skipped`로 센다.
- 보고서의 목록(conflicts/ambiguousKeys/missingKeys)은 프로필당 200개까지(`listsTruncated`), 개수는 항상 전체다.

### 10.6 설계 대비 변경·결정
| 항목 | 내용 |
|---|---|
| `CollectionRun.source` 추가 | 가져오기 구분(§10.4). 입력 전용. |
| `ColumnMetadataOverlay.objectId?` 추가 | 컬럼 overlay의 소속 객체. |
| overlay 타임스탬프 | 가져온 overlay의 `updatedAt`은 레거시 값이 아니라 가져온 시각이다. |
| 이력 actor | importer는 사용자 없이 `source='import'`(설계의 "실행 관리자"는 인증이 생기는 GPTWEB-6 이후). |
| 관계 타입 | 레거시는 구분이 없어 모두 `semantic`으로 가져온다. |
| `semantic-overlays.json` | JSONL이 있으면 무시한다(확장의 읽기 동작과 같다). 둘 다 있으면 경고. |
| 다이어그램 권한 | 소유자만 변경. 공유 편집은 GPTWEB-6. |

### 10.7 위험·후속
- 스냅샷이 없는 프로필은 PostgreSQL key를 변환하지 못한다(경고로 표시). 이 경우 스냅샷을 먼저 가져오거나 재수집한 뒤 다시 실행한다(overlay는 멱등).
- 가져오기는 프로필 단위로 순차 실행하고 overlay를 건별로 쓴다(수천 건이면 왕복 지연이 크다). 일회성 도구라 배치화는 하지 않았다.
- auto overlay는 `for update`로 기존 행을 잠근다. 같은 연결의 사용자 편집이 게시와 겹치면 게시 트랜잭션이 끝날 때까지 기다린다(연결당 수집 1개라 길지 않다).
- 백업/복구: 새 DB로의 복원(4.1)은 `CREATEDB` 권한이 없어 리허설하지 못했다. 결과와 한계는 `docs/runbooks/backup-restore.md` §7.


### 10.8 코덱스 리뷰 반영 (phase 2)
- **레거시 PostgreSQL key (GPTWEB-35)**: 이전 구현은 key를 레거시 스냅샷(옛 id)에 대해 맞춰 재수집 뒤 고아가 될 수 있었다. 결정: ① 연결에 어댑터가 수집한(`source`가 import가 아닌) 최신 collection이 있으면 레거시 스냅샷은 **가져오지 않고**(그 collection이 최신으로 유지된다) overlay key를 그 collection의 id에 대해 `migrateLegacyPostgresObjectKey`로 변환한다. ② 없으면 스냅샷 자체의 id를 먼저 현재 형식으로 바꿔서 저장한다: `fk:s.c`는 FK의 소스 테이블로 `fk:s.t.c`, `trigger:s.n`은 `tableId`가 있을 때 `trigger:s.t.n`. 루틴(시그니처)과 `tableId` 없는 트리거는 레거시 데이터로 만들 수 없으므로 옛 id 그대로 두고 보고서 `unresolvableKeys`/`keys.unresolvable`와 경고로 알린다(추측 금지). 재수집한 뒤 import를 다시 실행하면 ①로 매핑된다. 이를 위해 `CollectionRun.source`는 `import`일 때 읽기 결과에도 나온다.
- **동시 생성**: object/column overlay 생성은 `insert … on conflict do nothing`이고 행이 없으면 `VersionConflictError`다(관계는 원래 그랬다). importer는 충돌로 기록하고 계속한다.
- **레이아웃 검증**: 패치는 엄격한 모양만 받는다(positions `{x,y}` 유한수·|값| ≤ 1e9, expanded boolean, viewport `{x,y,zoom}` zoom 0.01–100, 알 수 없는 필드 거부, 노드 key 1–1024자, 한 패치 500키 이하). 병합 결과는 positions·expanded 각 500키, 직렬화 256 KB 이하여야 한다. PostgreSQL은 `FOR UPDATE`로 최신 layout을 읽어 병합하고 같은 UPDATE 문에서 상한을 검사한다(위반이면 0행 → 소유자 확인 후 `InvalidArgumentError`). 크기는 jsonb 텍스트 기준이라 JSON.stringify와 몇 % 다를 수 있다.
- **보고서 합계**: totals는 목록을 자르기 전 전체 개수로 계산한다(`listCounts`, `listsTruncated`).
- **도구 인자**: pg_dump/pg_restore에는 접속 정보를 환경 변수로만 넘기고 실패는 도구 이름과 종료 코드(+마스킹된 stderr 첫 줄)만 출력한다(`pgTools.ts`).

## 마이그레이션 0002: search_index_state (GPTWEB-9)

`0002_search_index_state.sql`: `search_index_state(connection_id pk → connections, collection_id, indexed_at)` + `(connection_id, collection_id) → collections` FK(on delete cascade). 검색 색인이 반영한 수집을 문서 행과 별개로 기록한다(객체 0개 수집은 `search_documents` 행이 없어 색인 여부를 알 수 없었다). 0001은 수정하지 않았고, 기대 스키마 버전은 번들된 마이그레이션 디렉터리에서 계산되므로 2가 된다.
