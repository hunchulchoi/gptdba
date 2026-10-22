# GPTWEB-7 연결 테스트·수집(인덱싱) 잡·메타데이터 조회 API

- 상태: 구현됨 (브랜치 `feat/gptweb-7-collection-api`)
- 근거: ADR GPTWEB-5 §4(불변식)·§5(REST), GPTWEB-6(권한·404/403·vault), GPTWEB-17(수집 수명주기·게시 원자성·보존), GPTWEB-20(포트), GPTWEB-36(안전한 오류)
- 완료 기준: 실패 시 이전 성공 스냅샷 유지, 성공 시 시각·수집 건수 표시, Oracle/PostgreSQL/MariaDB 동등 지원

## 1. 수집 잡 모델

`apps/server/src/jobs/collectionRunner.ts` — 프로세스 내 큐(단일 인스턴스 전제).

```
POST /collections ─▶ reserve ──▶ pending ──(슬롯 확보)──▶ running ──▶ saving ──▶ succeeded
                        │            │                       │          (한 트랜잭션: 게시)
        409 COLLECTION_IN_PROGRESS   └─ cancel ─▶ failed(CANCELLED)    └─ 실패 ▶ failed(SAVE_FAILED)
                                                  running 중 cancel / timeout / shutdown / 어댑터 오류 ▶ failed(code)
```

| 단계(`phase`) | 의미 |
|---|---|
| `queued` | pending, 전역 동시성 슬롯 대기 |
| `connecting` | 연결 레코드·제외 규칙·vault 복호화 |
| `collecting` | `adapter.collect` 실행(AbortSignal + timeout 전달) |
| `saving` | 제외 규칙 적용 후 `saveCollection` (이 단계는 취소 불가, 409) |
| `done` / `failed` | 저장소 상태에서 유도(`succeeded` / `failed`) |

- `connecting`/`collecting`/`saving`/`queued`는 프로세스 메모리에만 있다(재시작하면 `ABANDONED`). DB의 `status`는 pending/running/succeeded/failed.
- **연결당 1개**: `collections_one_active_uq`(부분 유니크 인덱스)가 보장. 위반 → `CollectionInProgressError` → 409 `COLLECTION_IN_PROGRESS`.
- **전역 동시성** `GPTDBA_COLLECT_CONCURRENCY`(기본 2), **잡 타임아웃** `GPTDBA_COLLECT_TIMEOUT_MS`(기본 10분). 어댑터가 신호를 무시해도 `withOperationContext`가 즉시 거절한다.
- **게시 원자성**: 잡은 `CollectionJobStore.reserve`로 pending 행을 만들고, `MetadataRepository.saveCollection(..., { collectionId })`가 그 행을 `running`으로 이어받아 적재·자동 overlay·`succeeded` 전환을 **한 트랜잭션**에서 한다(`beforePublish` 실패 시 이전 최신 유지, 행은 `failed/SAVE_FAILED`). 게시 후 `pruneCollections`(최근 30개 + pinned, 실패 7일)를 연결 단위로 호출한다. 정리 실패는 로그만 남기고 잡은 성공으로 둔다.
- **단일 수집기(collector lease)**: 응용 스키마당 수집 러너는 한 인스턴스만 돈다. `PostgresCollectorLock`이 풀에서 뺀 전용 연결에 세션 수준 `pg_try_advisory_lock(<고정 네임스페이스>, hashtext(<스키마>))`를 프로세스 수명 동안 잡는다(10초 하트비트, 연결이 죽으면 서버가 락을 풀고 `onLost` 호출). `Collector`가 이를 관리한다.
  - 락을 얻으면: `runner.activate()` = 이전 보유자가 남긴 pending/running을 `ABANDONED`로 만들고(`abandonOrphans`, retention의 코드·문구 재사용) 작업을 받기 시작하며 retention 스윕을 켠다. `/health`의 `collector`는 `active`.
  - 못 얻으면 `standby`: 러너 비활성, `abandonOrphans` **실행 안 함**(다른 인스턴스의 살아 있는 잡을 건드리지 않음), 수집 시작·취소는 503 `COLLECTOR_UNAVAILABLE`, 읽기 API는 정상. `GPTDBA_COLLECTOR_RETRY_MS`(15초)마다 인수를 시도한다.
  - 종료 시 `collector.stop()` = 러너 종료 후 락 반환. 락을 잃으면 `deactivate()`(진행 중 잡 abort) 후 standby로 내려가 다시 경쟁한다.
  - 이로써 동시성 상한·큐·단계 등 프로세스 로컬 한계가 전역 한계가 된다(수집기는 항상 하나).
- **슬롯 해제 시점**: 취소·타임아웃·실패 후에도 슬롯(전역 상한)과 연결 잠금은 **어댑터 호출 promise가 실제로 끝날 때까지** 유지된다(드라이버 작업이 쌓이는 것을 막음). API에는 취소/타임아웃이 즉시 `failed`로 보이고, 같은 연결의 새 시작은 그동안 409, 전역 상한도 그대로다. 상한 `GPTDBA_COLLECT_RELEASE_GRACE_MS`(60초) 후에는 슬롯을 풀고 `leaked driver work`로 경고 로그를 남긴다. 어댑터가 뒤늦게 돌려준 결과는 버린다.
- **입장 제어**: `start()`는 종료와 직렬화된다. 종료가 시작된 뒤 도착하거나 예약 도중 종료가 시작되면 `ShuttingDownError`, 이미 만든 예약은 `SHUTDOWN`으로 실패 처리한다(진행 중 시작도 종료가 기다린다). 예약 **전에** 대기열 한도를 검사한다: 전역 대기 `GPTDBA_COLLECT_MAX_QUEUED`(50), 요청자별 활성(대기+실행) `GPTDBA_COLLECT_MAX_QUEUED_PER_USER`(5) 초과 시 429 `QUEUE_FULL`(시스템 실행은 사용자 한도 제외).
- **요청자 재검증**: 실행 직전(복호화 전) `authorize(userId, connectionId)`로 계정이 활성이고 `collect` 권한이 남았는지 다시 확인한다. 아니면 `FORBIDDEN`으로 실패하고 비밀번호 복호화·DB 접속을 하지 않는다.
- **메타데이터 예산**: `collect` 직후, 제외 필터·정규화 복사 이전에 객체 수(`GPTDBA_COLLECT_MAX_OBJECTS` 20만)·열 수(`..._MAX_COLUMNS` 200만)·직렬화 크기(`..._MAX_BYTES` 256MiB)를 검사해 초과하면 `METADATA_TOO_LARGE`. 크기 검사는 개수를 통과한 경우에만 하며 일시적으로 직렬화 문자열 하나를 만든다. 어댑터 쪽 스트리밍으로 메모리 상한을 두는 것은 후속(지금은 어댑터가 전체를 메모리에 올린 뒤 검사한다).
- **retention**: 게시 후뿐 아니라 실패·취소·타임아웃 후에도 해당 연결을 정리한다(한 단계당 `retentionTimeoutMs` 10초로 제한, 실패는 로그만). 활성 수집기는 `GPTDBA_RETENTION_INTERVAL_MS`(1시간)마다 모든 연결을 스윕한다.
- **종료**: `shutdown()`은 새 요청을 `SHUTTING_DOWN`(503)으로 거절하고 대기 중인 잡은 `SHUTDOWN`으로 실패시키며 실행 중인 잡의 신호를 abort한 뒤 `GPTDBA_SHUTDOWN_WAIT_MS`(기본 8초)까지만 기다린다. 남은 잡은 강제로 `SHUTDOWN` 실패 처리. `main.ts`가 pool을 닫기 전에 `collector.stop()`을 호출한다.
- **비밀**: 복호화한 비밀번호는 `execute()` 지역 변수에만 있고 어댑터에만 전달된다. 로그에는 연결/수집 id, 안전 코드, (이미 마스킹된) `getDiagnostic`만 남기고 오류 메시지는 쓰지 않는다. 저장되는 `error_message`는 코드별 고정 문구.
- 드라이버 `spec.options`에는 문자열/숫자/불리언만 전달한다(`indexExclusions` 같은 앱 설정은 서버에 남는다).

## 2. 오류 코드

수집 `errorCode`(고정 문구, `classifyCollectionFailure`):
`PERMISSION_DENIED`, `AUTHENTICATION_FAILED`, `CONNECTION_FAILED`, `TIMEOUT`, `QUERY_FAILED`, `CANCELLED`(사용자), `SHUTDOWN`, `UNSUPPORTED_CAPABILITY`, `UNKNOWN_ADAPTER`, `NOT_FOUND`(연결 삭제/보관), `SECRET_UNAVAILABLE`, `INVALID_EXCLUSIONS`, `SAVE_FAILED`, `FORBIDDEN`(요청자 권한 상실), `METADATA_TOO_LARGE`, `ABANDONED`, `INTERNAL_ERROR`.

동기 원본 DB 호출(DDL·미리보기)의 HTTP 매핑 — 앱 자체의 `FORBIDDEN`/`UNAUTHENTICATED`와 절대 겹치지 않게 별도 코드:

| 원인 | HTTP | code |
|---|---|---|
| 원본 DB 권한 부족 (GPTWEB-36) | 403 | `PERMISSION_DENIED` |
| 원본 DB 인증 실패 | 503 | `AUTHENTICATION_FAILED` (401이 아님: 브라우저가 세션 만료로 오해하지 않게) |
| 접속 실패 | 503 | `CONNECTION_FAILED` |
| 타임아웃 | 503 | `TIMEOUT` |
| 쿼리 실패 | 502 | `QUERY_FAILED` |
| 동시 호출 상한 초과 | 503 | `BUSY` |
| capability 미지원(kind별 DDL, 미리보기 불가) | 422 | `UNSUPPORTED_CAPABILITY` |
| 분류되지 않은 오류 | 500 | `INTERNAL_ERROR` |

그 밖: `COLLECTION_IN_PROGRESS` 409, `QUEUE_FULL` 429, `COLLECTOR_UNAVAILABLE` 503(standby 인스턴스), `SHUTTING_DOWN` 503, `UNKNOWN_ADAPTER` 422, 잘못된 커서/제외 규칙 422 `INVALID_ARGUMENT`, 형식 오류(쿼리·경로의 잘못된 % 이스케이프 포함) 400 `BAD_REQUEST`.

## 3. 제외 규칙

`packages/core/src/domain/exclusionRules.ts` (확장의 `metadataExclusionFilter`를 이식). `connections.options.indexExclusions = { tableIds: string[], patterns: string[] }`.

- 정확 id + 정규식(플래그 없음, 비앵커)을 `schema.name`에 적용. 제외된 테이블의 열·PK·FK(양 끝)·인덱스, 제외된 테이블의 트리거(확장에는 없던 규칙)도 함께 제거. 스키마는 남긴다. 제외 건수는 수집 `warnings`에 기록(`N objects excluded by exclusion rules`).
- 검증(`normalizeExclusionRules`): 패턴 ≤ 200자 · 200개, id ≤ 5000개. `normalizeConnectionFields`에서도 호출되므로 `POST/PATCH /connections`의 `options`도 같은 검증을 받는다. 저장된 규칙이 나중에 유효하지 않으면 수집은 어댑터 호출 전에 `INVALID_EXCLUSIONS`로 실패.
- **ReDoS 방어(엄격)**: JS 정규식에는 타임아웃이 없으므로 실행하지 않고 형태로 거절한다. 거절: 문법 오류, 역참조(`\1`, `\k`), 모든 lookahead/lookbehind·이름 있는 그룹(`(?=` `(?!` `(?<=` `(?<!` `(?<n>`; `(?:`만 허용), **그룹에 붙은 모든 한정자**(`*` `+` `?` `{n}` `{n,}` `{n,m}`: `(a|aa){40}`, `(a+)+`, `(a|a?)+`, `(.*a){20}`, `([a-z]+)*$`, `(a{1,10}){10}`, `(foo)?`), 반복 한정자(`*` `+` `{n,}` `{n,m>1}`) 4개 이상, 패턴 200자 초과. 따라서 허용되는 패턴은 "반복이 최대 3번인 원자의 나열"뿐이라 입력이 짧으면 다항식(저차)이다. **변경점**: `(foo|bar)+`는 이제 거절되고 `(foo|bar)`(한정자 없음)는 허용된다. `^(?!app\.)` 같은 lookahead도 거절된다(특정 스키마만 포함하려면 제외할 스키마별 패턴을 쓴다).
- **이름 길이 상한**: 패턴은 정규화된 이름(`schema.name`)이 256자 이하일 때만 시험한다. 더 긴 이름은 패턴과 **일치하지 않는 것으로 처리**(제외되지 않고 수집됨)하며 수집 `warnings`에 건수를 남긴다. 정확 id(`tableIds`)는 길이와 무관하게 적용된다. 허용 패턴들이 256자 적대적 이름에서 50ms 안에 끝나는지 테스트가 검증한다.
- 규칙 변경은 **다음 수집부터** 적용. 이미 게시된 수집은 다시 쓰지 않는다. `PATCH /connections`로 `options`를 통째로 바꾸면 규칙도 바뀐다(admin 동작).

## 4. API (`/api/v1`, 모두 `config.access` 선언 + 서비스 재검사)

| 메서드·경로 | 권한 | 설명 |
|---|---|---|
| `POST /connections/:cid/test` | collect | 연결 테스트 `{ok, message, serverVersion?, latencyMs}` (타임아웃 `GPTDBA_TEST_CONNECTION_TIMEOUT_MS` 15초; 실패는 200 + `ok:false` + 고정 문구) |
| `POST /connections/:cid/collections` | collect | 수집 시작 → 202 `{collectionId, status:"pending"}`; 실행 중이면 409 |
| `GET /connections/:cid/collections?limit&cursor` | read | 이력(최신순; 상태·요청자·시각·건수·오류·pinned). limit 1..100(기본 20) |
| `GET /connections/:cid/collections/:colId` | read | 상세 + `phase` + `warnings` |
| `POST /connections/:cid/collections/:colId/cancel` | collect | pending/running 취소 → `failed/CANCELLED`. 끝난 수집 409, saving 중 409 |
| `PUT` / `DELETE /connections/:cid/collections/:colId/pin` | admin | 보존 정책에서 제외(게시된 수집만; 그 외 422) |
| `GET /connections/:cid/exclusions` | read | 제외 규칙 |
| `PUT /connections/:cid/exclusions` | edit | 규칙 교체(검증 실패 422) |
| `GET /connections/:cid/schemas` | read | 스키마 목록 |
| `GET /connections/:cid/objects?schema&kind&cursor&limit` | read | 모든 kind. `kind`는 쉼표 목록, limit 1..1000(기본 200) |
| `GET /connections/:cid/objects/:oid` | read | 객체 + overlay(`overlay`, `effectiveComment`) |
| `GET /connections/:cid/objects/:oid/columns` | read | 열 + 열 overlay |
| `GET /connections/:cid/objects/:oid/keys` | read | PK + 관련 FK |
| `GET /connections/:cid/objects/:oid/indexes` | read | 인덱스 |
| `GET /connections/:cid/graph?around=&depth=` / `?schema=` | read | 이웃 그래프(depth 1..3, 기본 1) / 스키마 그래프. 둘 중 정확히 하나 |
| `GET /connections/:cid/objects/:oid/ddl` | read | 원본 DB에서 DDL. capability `sourceKinds` 확인, `resolveObjectRef`로 실제 스키마명 사용 |
| `GET /connections/:cid/objects/:oid/preview?limit=` | preview 플래그 | 행 미리보기. limit 1..100(기본 20; 어댑터 상한과 동일), table/view만 |

읽기 API 공통: `?collection=<uuid>`(없으면 최신 게시본), 응답에 `connectionId`·`collectionId`. 수집이 없으면 404 `NOT_FOUND`. 경로의 객체 id는 URL 인코딩(`table%3Apublic.t0`); 잘못된 % 이스케이프는 400 `BAD_REQUEST`. 객체 id는 최대 2048자(초과 400); Fastify `maxParamLength`를 4096으로 올려 긴 id가 414로 떨어지지 않는다(기본 100). DTO는 `packages/core/src/api/contracts.ts`(`searchText` 같은 내부 필드는 노출하지 않음).

권한: 낯선 사용자는 모든 라우트에서 404(연결 없음과 동일), 단계 부족은 403 `FORBIDDEN`. 이전의 `preview` 501 스텁은 제거했다.

## 5. 구성 요소

| 위치 | 내용 |
|---|---|
| `packages/core/src/ports/collectionJobs.ts` | `CollectionJobStore`, `CollectionRecord` |
| `packages/core/src/ports/metadataRepository.ts` | `saveCollection(..., { collectionId })` |
| `packages/core/src/domain/{exclusionRules,collectionFailure}.ts` | 제외 규칙·실패 분류 |
| `packages/core/src/testing/` | `InMemoryCollectionJobStore`, `describeCollectionJobStoreContract` |
| `apps/server/src/jobs/` | `CollectionRunner`, `Collector`(리스), `specFor/credentialsFor` |
| `apps/server/src/store/postgres/postgresCollectorLock.ts` | 세션 수준 advisory lock |
| `apps/server/src/store/postgres/postgresCollectionJobStore.ts` | PG 구현(`collections` 테이블; 마이그레이션 변경 없음) |
| `apps/server/src/services/{collection,metadataQuery,source}Service.ts` | 유스케이스 + 권한 재검사 |
| `apps/server/src/http/collectionRoutes.ts` | 라우트 |

설정 환경 변수: `GPTDBA_COLLECT_CONCURRENCY`, `GPTDBA_COLLECT_TIMEOUT_MS`, `GPTDBA_SHUTDOWN_WAIT_MS`, `GPTDBA_COLLECT_RELEASE_GRACE_MS`, `GPTDBA_COLLECT_MAX_QUEUED`, `GPTDBA_COLLECT_MAX_QUEUED_PER_USER`, `GPTDBA_COLLECT_MAX_OBJECTS`, `GPTDBA_COLLECT_MAX_COLUMNS`, `GPTDBA_COLLECT_MAX_BYTES`, `GPTDBA_RETENTION_INTERVAL_MS`, `GPTDBA_SEARCH_INDEX_TIMEOUT_MS`·`GPTDBA_SEARCH_INDEX_BATCH`(GPTWEB-9 검색 색인), `GPTDBA_COLLECTOR_RETRY_MS`, `GPTDBA_TEST_CONNECTION_TIMEOUT_MS`, `GPTDBA_SOURCE_TIMEOUT_MS`(DDL·미리보기, 30초), `GPTDBA_SOURCE_CONCURRENCY`(원본 DB 동기 호출 동시 8).

## 6. 한계·후속

- 수집기는 응용 스키마당 하나(advisory lock). 여러 인스턴스를 띄워도 읽기 API는 모두 처리하고 수집은 락 보유자만 한다. 수집기 인스턴스가 죽으면 standby가 `GPTDBA_COLLECTOR_RETRY_MS` 안에 인수한다. 부하 분산된 수집(여러 수집기)은 잡 클레임과 하트비트가 필요해 후속.
- `/health`의 `collector`는 이 인스턴스의 상태만 말한다. phase는 수집기 프로세스의 메모리에만 있어 standby의 상세 조회는 `queued`/`collecting`으로 근사한다.
- 진행률은 단계만(행/객체 단위 진행률 없음). Oracle은 thin 모드 easy connect만(ADR §1).
- DDL·미리보기 감사 로그는 GPTWEB-31. 검색 색인 갱신은 GPTWEB-18에서 게시 이후 훅으로 붙인다.
- 정규식 가드는 형태 기반이라 보수적이다(§3). 필요하면 RE2 같은 선형 시간 엔진으로 교체.
- 제외 규칙 수정과 `PATCH /connections`의 `options` 교체는 읽기-수정-쓰기라 동시에 하면 한쪽이 덮어쓸 수 있다.

## 7. 테스트

core: 제외 규칙(정규화·ReDoS 거절·필터), 실패 분류, 잡 저장소 **계약**(인메모리). server: 같은 계약을 PG에, `saveCollection({collectionId})` 이어받기(미지의/타 연결/끝난 예약, 게시 실패 시 이전 최신 유지), 러너(성공·실패·분류·타임아웃·취소·중복·동시성 상한·단계·제외·비밀 누출 없음·종료·복구), HTTP(권한·모든 경로·오류 매핑·overlay 병합·페이지·낯선 사용자 스윕은 기존 `authHttp`가 `accessRoutes`로 수행), 종단 간(실제 어댑터): 스테이지 PG 임시 스키마, `GPTDBA_TEST_POSTGRE_URL`(읽기 전용), `GPTDBA_TEST_MARIADB_URL`(읽기 전용).
