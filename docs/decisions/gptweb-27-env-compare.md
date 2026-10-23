# GPTWEB-27 환경 간 스키마 비교 (dev·stg·prod)

- 상태: 구현됨 (브랜치 `feat/gptweb-27-env-compare`)
- 완료 기준
  - 세 DB 각각에서, 같은 종류의 DB끼리 비교할 수 있다.
  - 객체·열·키·인덱스의 차이를 보여 준다.
  - 스키마 이름이 다르면 매핑 규칙으로 맞출 수 있다.
  - 차이 목록을 내보낼 수 있다.
- 재사용: GPTWEB-23 `diffSchemas`(core 순수 함수), DTO 모양, 변경 화면 UI. GPTWEB-24 내보내기(xlsx·md) 렌더링 방식.

## 1. 핵심: 비교 전에 이름 공간을 맞춘다 (core 순수 함수)

- `diffSchemas`는 객체 id로 짝을 짓는다. 그런데 id에는 스키마 이름이 들어가고(`table:app_dev.orders`), 연결이 다르면 스키마 이름이 다를 수 있다.
- 그래서 `alignForComparison(base, target, schemaMap)`이 두 스냅샷을 공통 키 공간으로 다시 쓴 뒤 `diffSchemas`에 넘긴다.
  - **매핑**
    - `schemaMap`이 비어 있으면 이름이 같은 스키마끼리 짝짓는다.
    - 비어 있지 않으면 매핑된 스키마만 남기고 나머지는 버린다.
    - 매핑은 1:1이어야 한다. 같은 base나 target이 두 번 나오면 400이다.
  - **공통 키**: `kind`, base 기준 스키마 이름, 객체 이름, 루틴 시그니처를 합친 문자열이다.
    - 루틴 시그니처 안의 타입 이름에도 스키마가 들어 있을 수 있다(예: `app_dev.mytype`). 이것도 매핑으로 치환한다.
  - **다시 쓰는 범위**: 객체 id, 열의 `tableId`, PK·인덱스의 `tableId`, FK의 출발·대상 객체 id, 트리거의 `tableId`, 스키마 id.
    - 열·키 비교는 원래 이름과 구조로 하므로 열 id는 바꾸지 않아도 된다. 다만 PK·FK·인덱스의 `columnIds`는 열 이름으로 풀어 비교하므로, 열 id 매핑을 함께 넘긴다.
  - 결과의 객체 id는 표시용으로 되돌린다. 삭제·변경은 base id, 추가는 target id다. 상세 조회 때 같은 정렬을 다시 쓴다.
- **비교 대상**
  - 수집된 메타데이터만 비교한다. 팀 overlay는 제외한다(GPTWEB-23과 같다).
  - 추가로 기본은 객체 주석과 열 주석 비교를 끈다. 환경마다 주석이 다른 경우가 흔해서 소음이 되기 때문이다. 옵션 `includeComments`로 켤 수 있다. → 저장된 비교에 `options: { includeComments: boolean; includeColumnOrder: boolean }`을 둔다(둘 다 기본 false).
  - 열 순서(`ordinal`)도 기본은 비교하지 않는다. 환경 한쪽에 열이 중간에 추가되면 뒤따르는 모든 열의 순서가 밀려 전부 "다름"으로 나오기 때문이다. 옵션 `includeColumnOrder`로 켤 수 있다. 환경 비교에만 적용하고 GPTWEB-23(`/changes`, `diffSchemas`)은 그대로 순서를 비교한다. 정렬 단계(`alignForComparison`)에서 순서를 지정하지 않을 때 모든 열의 `ordinal`을 0으로 맞춰 `diffSchemas`를 바꾸지 않고 구현한다.
  - 옛 행(options에 `includeColumnOrder`가 없음)은 false로 읽는다.
- **DB 종류**: 두 연결의 `adapterId`가 다르면 400 `ADAPTER_MISMATCH`다. 타입 표기가 달라 의미 있는 비교가 안 되기 때문이다.

## 2. 저장 (migration 0006)

- `env_comparisons`

  | 열 | 내용 |
  |---|---|
  | `id` uuid | |
  | `name` | |
  | `base_connection_id` | `connections`를 참조, 연결을 지우면 같이 지운다(`cascade`) |
  | `target_connection_id` | 위와 같다 |
  | `schema_map jsonb` | 배열 |
  | `options jsonb` | |
  | `created_by` | 사용자를 지우면 null(`set null`) |
  | `created_at`, `updated_at` | |
  | `version` | 낙관적 잠금 |

  - base와 target은 서로 다른 연결이어야 한다(check).
- 보여 주는 조건: 두 연결을 모두 read할 수 있는 사용자에게만 목록과 결과를 보여 준다. 다른 사용자에게는 404다.
- 수정·삭제 조건: 만든 사람이나 시스템 관리자만 할 수 있다. 두 연결의 read 권한도 계속 필요하다.

## 3. API

| 경로 | 설명 |
|---|---|
| `GET /api/v1/comparisons` | 볼 수 있는 비교 목록 |
| `POST /api/v1/comparisons`, `PUT /…/:id`, `DELETE /…/:id` | 쓰기(CSRF·Origin 규칙 그대로) |
| `GET /…/:id/result?base=&target=&kind=&change=&cursor=&limit=` | `EnvComparisonResultResponse` |
| `GET /…/:id/result/objects/:oid?base=&target=` | `EnvComparisonObjectResponse` |
| `GET /…/:id/export?format=xlsx\|md&…` | 차이 목록 파일. 요약 시트와 객체별 상세(열·키 변경) |

- 연결 라우트(`/connections/:cid`) 밖에 있으므로 서비스가 두 연결에 대해 `permissions.assert`를 직접 한다.
  - 권한 확인은 스냅샷을 열기 전에 한다.
  - 두 연결의 수집은 각각 `readSnapshot`으로 읽는데, 하나를 다 읽고 닫은 뒤 다음을 읽는다. 클라이언트를 동시에 두 개 잡지 않기 위해서다.
- 계산 결과는 (비교 id, version, base 수집, target 수집) 키로 짧게 LRU 캐시한다.
- 상한은 GPTWEB-23과 같다(열 200만 → `METADATA_TOO_LARGE`).
- 기본 수집은 각 연결의 최신 게시본이다. 지정한 수집이 그 연결의 게시본이 아니면 404다.
- API 토큰(GPTWEB-26) 범위에는 넣지 않는다. 연결 read 라우트가 아니므로 토큰으로는 403이다(fail closed). MCP 도구 추가는 후속으로 둔다.
- 패스키 등록 강제(GPTWEB-38) 규칙도 자동으로 적용된다.

## 4. 웹

- 상단 탐색에 "환경 비교"를 둔다(`/compare`).
- 목록: 이름, 기준 연결 → 대상 연결, 만든 사람, 수정일. 만들기 버튼.
- 만들기·편집 폼
  - 이름.
  - 기준 연결과 대상 연결. 대상 목록에는 기준과 같은 DB 종류만 나온다.
  - 스키마 매핑 행 추가. base와 target 스키마를 각 연결의 스키마 목록에서 고른다.
  - 주석 포함 체크박스.
- 결과 화면 `/compare/:id?base=&target=&kind=&change=`
  - GPTWEB-23 변경 화면 컴포넌트를 재사용하고 표기만 바꾼다. 추가는 "대상에만", 삭제는 "기준에만", 변경은 "다름".
  - 수집 선택기는 기준·대상 각각 따로 있다.
  - 객체를 클릭하면 상세를 보여 준다.
  - 내보내기 버튼(Excel, Markdown)을 둔다.

## 5. 검증

- core 단위 테스트
  - 스키마 이름이 다른 두 스냅샷이 매핑 후 같다고 나오는지.
  - 매핑이 없으면 스키마별로 짝짓는지.
  - 시그니처 안의 스키마 치환.
  - FK 대상 재작성.
  - 매핑 밖 스키마는 버리는지.
  - 1:1 위반이 오류가 되는지.
  - 주석을 기본으로 무시하는지.
- 서버
  - 권한(한쪽 연결만 read 가능하면 404).
  - 어댑터가 다를 때.
  - 수집 지정과 검증.
  - 페이지.
  - 내보내기.
  - 버전 충돌.
  - PG·메모리 두 스택.
- 수용(실제 DB)
  - PostgreSQL: 임시 스키마 두 개(`gptdba_test_*_dev`, `_prod`)에 차이를 만들고, 같은 DB에 연결 두 개를 등록해 매핑으로 비교한다.
  - MariaDB도 같은 방식으로 한다. 임시 DB 두 개.
- E2E 1개: 비교를 만들고, 결과를 보고, 상세를 보고, 내보낸다.

## 6. 범위 밖

- 다른 종류 DB끼리 비교(Oracle ↔ PostgreSQL).
- 객체 이름 매핑(테이블 이름 접두어 차이 등). 지금은 스키마 이름 매핑만 한다.
- 데이터 비교.
- 동기화 DDL 생성.
- MCP 도구.

## 7. 구현 메모

코어·서버 구현 결과와 설계에 없던 결정을 적는다. 웹(§4)은 별도 작업이다.

### 코드 위치

- core
  - `domain/envCompare.ts`: `validateSchemaMap`, `alignForComparison`, `diffEnvironments`(정렬 → `diffSchemas` → 표시용 id·스키마 라벨로 되돌림, 같은 객체 목록 `unchangedObjects` 포함).
  - `domain/envCompareExport.ts`: `buildComparisonDocument`. GPTWEB-24 `DefinitionDocument` 모양을 그대로 써서 기존 Markdown·xlsx 렌더러(이스케이프, 시트 이름 규칙, 텍스트 전용 셀)를 재사용한다.
  - `ports/envComparisonRepository.ts`(+ `normalizeEnvComparisonInput`), `testing/inMemoryEnvComparisonRepository.ts`, `testing/contracts/envComparisonContract.ts`.
- server
  - `migrations/0006_env_comparisons.sql`, `store/postgres/postgresEnvComparisonRepository.ts`.
  - `services/envComparisonService.ts`, `http/comparisonRoutes.ts`(`registerCollectionRoutes`가 `deps.comparisons`가 있을 때 등록), `services/snapshotLoader.ts`(GPTWEB-23의 수집 읽기를 꺼내 공유).
- 테스트: `packages/core/test/envCompare*.test.ts`, `apps/server/test/envComparisonHttp.test.ts`, `postgresEnvComparisonRepository.contract.test.ts`, `acceptance/envCompare.acceptance.test.ts`(PostgreSQL·MariaDB 실제 DB).

### 정렬 규칙의 세부

- 공통 키는 `kind:스키마.이름[(시그니처)][@트리거 대상 테이블]`이고 구성 요소는 `% . ( ) , @ : #`를 퍼센트 인코딩해서 서로 다른 객체가 같은 키가 되지 않게 한다. 열 id는 `테이블키#열이름`이다.
- 시그니처 안의 스키마 치환은 맨 앞 한정자(`app_dev.mytype`, `"app dev".mytype[]`)만 본다. 따옴표 여부는 양쪽 모두 정규화하므로 `"x".t`와 `x.t`는 같다. 매핑되지 않은 스키마 이름은 그대로 둔다.
- 매핑 밖 스키마의 객체를 가리키는 FK 대상·대상 열은 `스키마.이름`, 열 이름으로 단순화해 양쪽이 같은 철자가 되게 한다(표시도 읽을 수 있다). 대상이 수집에 없으면 원래 id를 쓴다.
- 매핑이 비어 있으면 한쪽에만 있는 스키마도 버리지 않는다. 그 스키마의 객체는 추가·삭제로 나온다(매핑이 있으면 매핑 밖은 모두 버린다는 설계와 대비).
- 결과의 `schemaName`은 매핑이 이름을 바꿀 때 `base → target`이다. 추가·삭제·같음·다름 모두에 적용한다. 정렬은 기준 이름으로 한다.
- 표시 id: 삭제·다름·같음은 기준 id, 추가는 대상 id. 상세 조회의 `oid`도 이 id다(같은 객체의 대상 쪽 철자로는 404). 같은 객체는 결과를 만들 때 함께 계산해 캐시에 둔다(`unchangedObjects`)라서 상세 때 다시 읽지 않는다.
- 열 순서(`ordinal`)는 `options.includeColumnOrder`가 켜졌을 때만 비교한다(기본 끔). 끄면 열이 중간에 추가·삭제돼도 뒤 열이 "다름"으로 나오지 않는다. 켜면 GPTWEB-23과 같이 순서가 밀린 열이 모두 "다름"(`ordinal`)으로 나온다. 옵션은 비교의 `version`에 묶인 결과 캐시 키에 이미 반영된다(옵션을 바꾸면 version이 올라간다).

### 서버 결정

- 오류 코드(설계의 "400"): `SAME_CONNECTION`, `ADAPTER_MISMATCH`, `INVALID_SCHEMA_MAP`은 모두 400이다. 이름이 비었거나 너무 길 때는 기존 도메인 오류처럼 422 `INVALID_ARGUMENT`, 본문 모양 오류는 400이다.
- 검사 순서: 두 연결의 read 권한(없으면 404) → 같은 연결 → 어댑터 종류 → 매핑 → 이름. 권한이 먼저라서 모르는 사용자는 400으로 연결의 존재를 알 수 없다.
- 수정·삭제: 볼 수는 있지만 만든 사람도 관리자도 아니면 403 `FORBIDDEN`이다(이미 볼 수 있어서 404로 감출 이유가 없다). PUT은 `expectedVersion`이 필수(없으면 400). 충돌은 409 `VERSION_CONFLICT`에 저장된 비교(`current`)를 싣는다. 새 정의의 두 연결에도 read 권한이 필요하다(없으면 404).
- 볼 수 없는 비교와 없는 비교는 메시지까지 같다(`Comparison "<id>" not found`). 처음 구현에서는 `Connection not found`가 나와서 존재 여부가 드러났고, 테스트가 잡아 고쳤다.
- 목록은 `listAccessibleConnectionIds` 한 번으로 거른다. 비교 한 건마다 권한 조회를 하지 않는다.
- 수집 지정: `base`·`target`은 각 연결의 `listCollections`(게시본)에서 찾는다. 스냅샷을 열기 전이라 클라이언트를 잡지 않는다. 없으면 404. 커서는 비교의 `version`, (기준 수집, 대상 수집) 쌍, 정규화한 필터(`kind` 집합을 정렬·중복 제거, `change`)에 묶이고, 하나라도 다르면 422 `INVALID_ARGUMENT`다(새 수집이 게시되거나 비교가 수정되거나 필터가 바뀌면 이전 커서는 못 쓴다). 웹은 필터·비교가 바뀌면 쿼리 키가 달라져 커서 없이 첫 쪽부터 다시 읽는다.
- 캐시: 키 `(비교 id, version, 기준 수집, 대상 수집)`, 항목 16개 LRU. 같은 키의 동시 요청은 하나의 계산을 공유한다(`inflight`). 열 상한(`maxChangeColumns`, 기본 200만)은 각 쪽 수집에 따로 적용한다.
- 내보내기: GPTWEB-24 세마포어(기본 2개 동시, 2초 대기 후 503 `BUSY`)를 비교 전용 인스턴스로 둔다(정의서 내보내기와 슬롯을 나누지 않는다). 권한 확인은 슬롯을 잡기 전에 한다. 상한은 객체 `MAX_EXPORT_OBJECTS`(2000), 변경 행 `MAX_EXPORT_COLUMNS`(10만)이고 넘으면 413 `EXPORT_TOO_LARGE`다. `kind`·`change` 필터가 적용되고 요약은 전체 건수다. 파일 이름은 `<비교 이름>-환경비교-<YYYYMMDD>`, 헤더는 GPTWEB-24와 같은 RFC 5987 `filename*`.
- 저장소: 비교를 만든 사용자가 지워지면 `created_by`가 null(그대로 보이고 `createdBy: null`), 연결이 지워지면 비교도 같이 지워진다(PG 외래 키, 메모리 구현은 연결을 모르므로 해당 없음). 이름 중복은 허용한다.
- 토큰·등록 강제: `/comparisons`는 `config.access`가 없는 라우트라서 토큰 범위 판정이 항상 거절한다(403 `TOKEN_SCOPE`), 등록 세션은 허용 목록 밖이라 403 `PASSKEY_ENROLLMENT_REQUIRED`다. 기존 전체 라우트 열거 테스트가 새 라우트를 자동으로 덮고, 비교 테스트에서도 모든 메서드를 직접 확인한다.

### 실제 DB에서 확인한 것

- PostgreSQL·MariaDB 모두, 같은 서버에 연결 두 개를 등록하고 제외 규칙으로 각자 자기 스키마만 수집한 뒤 매핑으로 비교해 정확한 차이(추가 테이블, 삭제 테이블, 삭제된 열, 타입 변경, FK 삭제, 인덱스 열 변경)가 나왔다. PostgreSQL은 스키마 안의 enum 타입을 인자로 받는 함수가 "같음"으로 나와서 시그니처 치환도 실제 값으로 검증됐다.
- 어댑터 한계(이번 범위 밖): PostgreSQL 어댑터의 `dataType`은 길이·정밀도를 담지 않는다(`numeric(10,2)`와 `numeric(12,2)`가 같다). 그래서 수용 테스트는 `integer`→`bigint` 변경으로 확인한다. MariaDB는 `int(11)`, `bigint(20)`처럼 표시 폭을 포함한다.
- MariaDB는 FK를 만들면 같은 이름의 인덱스가 함께 생기므로 FK 삭제는 인덱스 삭제도 함께 보여 준다(키·인덱스 변경 2건).
