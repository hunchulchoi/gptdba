# GPTWEB-9 메타데이터 검색·객체 상세·DDL 화면

- 상태: 구현됨 (브랜치 `feat/gptweb-9-search-detail-ddl`)
- 근거: ADR GPTWEB-5 §5, GPTWEB-17 §검색(search_documents·trgm 인덱스), GPTWEB-20(SearchBackend 포트·계약 키트·SearchService), GPTWEB-7(읽기·DDL API, 오류 매핑), GPTWEB-8(웹 셸)
- 완료 기준: 종류별 적절한 상세 표시, DB별 DDL 실패·미지원 안내, 권한 없는 API 접근 차단
- 범위 밖: 의미 검색·임베딩(GPTWEB-18/19 — 이 이슈는 "AI 검색"으로 표현하지 않는다), overlay 편집(GPTWEB-11), 행 미리보기 화면(GPTWEB-14)

## 1. 서버: 문자열 검색

### 1.1 `PostgresLexicalSearchBackend` (`apps/server/src/store/postgres/`)
- `SearchBackend` 구현, `capabilities.modes = ["exact", "partial"]`. core 계약 키트(`describeSearchBackendContract`)를 그대로 통과해야 한다.
- 테이블 `search_documents`(마이그레이션 v1에 이미 있음, 변경 없음).
  - exact: `lower(name) = lower($q)` 또는 열 이름 정확 일치 또는 태그 정확 일치.
  - partial: `name ilike '%q%'` / `name % q`(trgm), `column_text ilike`, `body ilike`. `ilike` 패턴의 `%`·`_`·`\`는 이스케이프한다. 점수는 `similarity`/`word_similarity` 기반, 이름 일치 > 열 > 설명.
  - **scope를 후보 생성 단계(WHERE)에서 적용**: `connection_id = any($connectionIds)`, `schemaIds`·`kinds`가 있으면 함께. 빈 `connectionIds`는 0건.
  - 이유(`reasons.detail`): `name equals "orders"`, `name contains "ord"`, `column "customer_id"`, `comment`, `tag "billing"`.
- `index(docs)`: `(connection_id, object_key)` upsert(`content_hash`는 정규화 입력의 sha256). `remove(refs)`: 삭제.

### 1.2 색인 갱신 (`apps/server/src/jobs/searchIndexer.ts`)
- **게시 직후** 러너가 해당 연결을 색인한다: 최신 수집의 객체 + 열 이름 + 수집 주석 + overlay(comment·note·tags)로 문서를 만들고 `index`, 최신 수집에 없는 key는 `remove`. 한 트랜잭션.
- 색인 실패는 수집을 실패시키지 않는다(로그만, prune과 같은 정책). 대신 **재조정**: 활성 수집기의 주기 스윕(retention과 같은 타이머)과 시작 시, `search_documents`의 collection_id가 최신 게시본과 다른 연결을 다시 색인한다.
- 대량 연결(객체 수만)은 배치(예: 1000건 단위) upsert.
- overlay 편집 API(GPTWEB-11)가 생기면 해당 객체만 재색인하는 훅을 붙인다(지금은 재조정 스윕이 다음 수집 시 반영).

### 1.3 API
`GET /api/v1/connections/:cid/search?q=&kind=&schema=&limit=&cursor=` — 권한 `read`(라우트 `config.access` + 서비스 재검사, 낯선 사용자 404).

| 파라미터 | 규칙 |
|---|---|
| `q` | trim 후 1..200자, 아니면 422 `INVALID_ARGUMENT` |
| `kind` | 쉼표 목록, 알 수 없는 kind 422 |
| `schema` | 스키마 id(선택) |
| `limit` | 1..100, 기본 20 |
| `cursor` | SearchService의 불투명 커서, 잘못되면 422 |

- scope는 서버가 주입: `connectionIds = [cid]`(권한 검사 통과 후). 요청 입력으로 다른 연결을 넣을 수 없다.
- 응답 `SearchResponseDto`(`packages/core/src/api/contracts.ts`): 각 hit를 **최신 게시본**의 `ObjectSummaryDto`로 채우고, 최신에 없는 객체(색인이 뒤처진 경우)는 버린다. `indexedCollectionId`로 색인 시점을 알려 준다. 게시본 없음 → 404 `NOT_FOUND`(다른 읽기 API와 동일).
- `SearchService`가 모드 우선순위·병합·커서를 담당한다(core에 이미 있음).

### 1.4 서버 구현 결정 (구현 후 기록)
- **점수**: exact는 이름 1000 > 열 900 > 태그 800. partial은 질의를 공백으로 나눈 항(최대 8개)마다 가장 높은 일치 필드 하나를 더한다: 이름 `3 + 항 길이/이름 길이`(최대 4), 열 2, 태그 1.5, 설명(body) 1. 둘 중 큰 값이 최종 점수이고 동점은 `(connection_id, object_key collate "C")`. 확장 함수(`similarity`)와 `%` 퍼지 연산자는 쓰지 않았다: 런타임 search_path에 의존하지 않고 오탈자 매칭의 오탐을 피한다. 후보 필터는 `ilike`라 trgm GIN 인덱스를 그대로 쓴다.
- **커서**: `o:<offset>` (결정적 정렬 위의 오프셋). `SearchService`는 항상 창(1000)을 처음부터 읽으므로 실사용에서는 백엔드 커서가 쓰이지 않는다.
- **문서 매핑**: `schema_key`=schemaId, `body`=객체 주석 + overlay comment/note + 열 주석(개행 구분), `column_text`=열 이름(개행 구분), `tags`=overlay tags. 열 overlay(comment/note)는 일괄 조회 API가 없어 색인하지 않는다.
- **색인 교체**: `PostgresLexicalSearchBackend.replaceConnection`이 한 트랜잭션에서 배치(기본 1000, `GPTDBA_SEARCH_INDEX_BATCH`) upsert 후 `collection_id <> 새 수집`인 문서를 지운다. 실패하면 전부 롤백되어 이전 색인이 남는다.
- **색인 표지**: `search_index_state(connection_id pk, collection_id, indexed_at)`(마이그레이션 `0002_search_index_state.sql`)가 "연결의 색인이 어느 수집을 반영하는가"를 문서 행과 독립적으로 기록한다. 객체가 0개인 수집도 색인된 것으로 표시되어 웹이 무한 폴링하지 않고 재조정도 반복하지 않는다. `replaceConnection`이 문서 교체와 같은 트랜잭션에서 갱신한다(부분 `index()`는 표지를 건드리지 않는다). 수집 삭제(retention) 시 cascade로 사라져 다음 재조정이 다시 색인한다.
- **취소**: `AbortSignal`이 중단되면 별도 짧은 연결로 `pg_cancel_backend`를 보내 락에 막힌 문장을 끊고, 쓰기마다 그리고 COMMIT 직전에 신호를 확인해 중단되었으면 ROLLBACK한다.
- **API 일관성**: 응답의 `indexedCollectionId`는 검색 **전에** 읽는다. 검색 중 색인이 커밋되면 hits가 표지보다 새로울 수는 있어도 오래될 수는 없어, 뒤처짐이 "최신"으로 잘못 보고되지 않는다.
- **트리거**: 러너가 게시 직후(retention보다 먼저, 한도 `GPTDBA_SEARCH_INDEX_TIMEOUT_MS` 10분) `indexSearch(connectionId)`를 호출한다. `SearchIndexer.reindex`는 멱등이다(색인된 수집 = 최신 게시본이면 `current`). 재조정은 컬렉터 활성화 직후 1회와 retention 스윕마다 수집 중이 아닌 모든 연결에 대해 수행한다. 수집 0개 객체인 연결은 색인된 문서가 없어 매번 재시도되지만 비용은 무시할 수준이다.
- **API**: `q`/`kind`/`limit`/`cursor` 값 검증은 서비스에서 해 422 `INVALID_ARGUMENT`로 통일한다(라우트 스키마는 모양과 과도한 길이만 400).

## 2. 웹

### 2.1 검색
- 헤더 검색창(현재 연결 범위, `/` 키로 포커스) → `/c/:cid/search?q=&kind=` (URL이 상태 — 공유·뒤로가기 가능).
- 결과: 이름·kind·스키마·설명 한 줄·일치 이유(정확/부분 배지 + detail), kind 필터 칩, "더 보기"(cursor). 빈 결과·짧은 검색어·색인 중(`indexedCollectionId !== collectionId` 또는 null) 안내.
- 문구에 "AI"·"의미"를 쓰지 않는다.

### 2.2 객체 상세 (kind별)
URL `?tab=`로 탭 상태를 공유한다(`overview|columns|keys|indexes|ddl`). kind에 없는 탭은 숨기고 잘못된 값은 첫 탭.

| kind | 탭 |
|---|---|
| table | 개요 · 열 · 키(PK, 참조하는/참조되는 FK, 대상 객체 링크) · 인덱스(유니크·열 순서) · DDL |
| view | 개요 · 열 · DDL |
| procedure / function | 개요(시그니처, 상태 valid/invalid) · DDL |
| package | 개요 · DDL |
| trigger | 개요(대상 테이블 링크) · DDL |
| sequence | 개요 · DDL |

- 개요: 이름·종류·스키마·설명(effectiveComment, overlay comment 우선)·태그·사용 상태·추정 행 수(table/view, "추정" 표시와 분석 시각).
- **DDL은 탭을 열 때만** 요청한다(원본 DB 접속). 복사 버튼. 오류는 코드별 안내: `UNSUPPORTED_CAPABILITY`(422) "이 DB에서는 이 객체 종류의 DDL을 제공하지 않습니다", `PERMISSION_DENIED`(403) "원본 DB 계정에 조회 권한이 없습니다", `AUTHENTICATION_FAILED`·`CONNECTION_FAILED`·`TIMEOUT`·`BUSY`(503), `QUERY_FAILED`(502), 그 밖 일반 오류 + 다시 시도. 앱 권한 부족 `FORBIDDEN`과 원본 DB 권한 부족 `PERMISSION_DENIED`를 다른 문구로 구분한다.
- DDL은 자동 재시도하지 않는다(원본 DB 부하).

### 2.3 그리드
열·키·인덱스는 일반 HTML 표로 충분하다(행 수가 작음). ADR §8의 Glide 대 TanStack Table 결정은 대용량 행 데이터가 필요한 미리보기(GPTWEB-14)로 미룬다.

## 9. 검증

- 테스트: adapters 193, core 292, server 463(스테이지 PG), web 135, 동결 확장 254. 핵심 수정 mutation check.
- PostgreSQL DDL: 카탈로그 재구성(기본값·identity(시퀀스 이름 포함)·생성 열·제약·FK는 `ALTER`·비제약 인덱스·주석·파티션(로컬 재정의 포함)·상속·외부 테이블·머티리얼라이즈드 뷰·시퀀스 옵션). 통합 테스트가 출력 DDL을 새 스키마에서 실행해 카탈로그 모양을 비교한다.
- 실제 서버 + 테스트 PostgreSQL(`pos_scm`)로 headless Chrome 점검: 헤더 검색(`/`), kind 칩·뒤로가기, 열 이름 검색, 객체 탭(`?tab=`) 새로고침 유지, DDL은 탭을 열 때만 요청. 페이지 오류 0.
- codex 교차 리뷰 3회(6건 + 8건 수정): 색인 풀 교착, 타임아웃·종료 시 중단/SQL 취소, 검색-색인 상태 경합, 빈 수집 색인 표시(마이그레이션 0002), 검색 자동 갱신, DDL 재요청 방지, 탭 URL 상태 보존, DDL 엣지 케이스 4종.
