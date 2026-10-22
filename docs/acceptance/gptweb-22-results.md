# GPTWEB-22 — 3개 DB 공통 수용 테스트 결과 (2026-10-22)

Oracle·PostgreSQL·MariaDB에 같은 개념 fixture로 MVP 흐름(연결 → 수집 → 정확/부분/의미 검색 → 객체 상세·DDL → 다중 ERD → 팀 overlay 보존 → 권한 부족)을 HTTP API(실제 인증 스택, 실제 어댑터)로 돌린 결과다.
**Oracle은 서버가 없어 실행하지 못했다(미검증).** fixture DDL과 스펙은 작성되어 있고 `GPTDBA_TEST_ORACLE_URL`이 있으면 자동으로 켜진다. 결과를 꾸며 넣지 않았다.

## 1. 테스트 환경·버전

| 대상 | 버전 | 용도 | 상태 |
|---|---|---|---|
| 앱 저장소 PostgreSQL (stage) | 18.6 (Debian 18.6-1.pgdg13+2), pg_trgm 1.6, pgvector 0.8.7 | 앱 저장소 + PostgreSQL 수집 대상(임시 스키마 `gptdba_test_acc_*`) | 실행·통과 |
| MariaDB (stage, `GPTDBA_TEST_MARIADB_ADMIN_URL`) | 11.4.13-MariaDB-ubu2404, `lower_case_table_names=0`, utf8mb4 | 수집 대상(임시 DB `gptdba_test_acc_*`, 계정 `gptdba_it`은 `gptdba_test_%`에만 ALL) | 실행·통과 |
| MariaDB (dev, `GPTDBA_TEST_MARIADB_URL`) | 11.4 | 읽기 전용(기존 `collectionE2e`, 어댑터 계약·권한 테스트) | 기존 테스트 통과 |
| PostgreSQL `pos_scm` (`GPTDBA_TEST_POSTGRE_URL`) | 18.6 | 읽기 전용(기존 `collectionE2e`) | 기존 테스트 통과 |
| Oracle | - | - | **미검증** (서버 없음, 가짜 드라이버 단위 테스트만 존재) |

어댑터가 선언한 지원 버전(`docs/capability-matrix.md`, 런타임 강제 아님): Oracle 18c+, PostgreSQL 11+, MariaDB 10.3+. 이번에 실제로 확인한 버전은 위 표의 PostgreSQL 18.6, MariaDB 11.4.13뿐이다.
의미 검색은 `FakeEmbeddingProvider`(네트워크 없음)로만 검증했다. 실제 OpenAI는 이 수용 테스트에 쓰지 않는다.

## 2. 실행 방법

```bash
set -a; . ./.env; set +a
GPTDBA_TEST_DATABASE_URL="$DATABASE_URL" npm run test:acceptance      # 이 스위트만 (루트 스크립트 → apps/server)
GPTDBA_TEST_DATABASE_URL="$DATABASE_URL" npm run test:workspaces      # 전체 (수용 테스트 포함)
```

| 환경 변수 | 없으면 |
|---|---|
| `GPTDBA_TEST_DATABASE_URL` | 스위트 전체 skip (앱 저장소 필요, PostgreSQL 수집 대상도 같은 서버) |
| `GPTDBA_TEST_MARIADB_ADMIN_URL` | MariaDB 흐름 skip (사유가 skip 이름에 표시) |
| `GPTDBA_TEST_ORACLE_URL` (`oracle://admin:pw@host:1521/SERVICE`, CREATE/DROP USER 가능 계정) | Oracle 흐름 skip, 사유 "not verified" |

파일: `apps/server/test/acceptance/{profiles.ts,crossDb.acceptance.test.ts,independence.acceptance.test.ts}`, fixture `packages/adapters/test/fixtures/acceptance/{postgres,mariadb,oracle}.sql`(+`load.ts`).
임시 스키마/DB는 `afterAll`에서 가장 먼저 삭제한다. 수집기는 소스 DB 전체를 읽으므로 스위트는 객체 제외 규칙(`PUT /exclusions`)으로 fixture 스키마만 남긴다(제외 규칙 자체도 실제 어댑터로 검증됨).

## 3. 공통 fixture (같은 개념 모델)

`customers`(PK, unique `email`, 표 주석 "Customer master", 열 주석 "고객 이름") · `"Orders"`(복합 PK `(tenant_id, order_no)`, `"CustomerId"` → customers FK, 복합 인덱스 `("CustomerId", status)`, 표 주석 "주문 헤더") ·
`"OrderItems"`(복합 PK 3열, **복합 FK** `(tenant_id, order_no)` → Orders) · `categories`(**자기 참조 FK**) · `audit_log`(FK 없음, 고립) · `"Order Notes"`(공백 포함 인용 이름) · `orders`(소문자 — `Orders`와 대소문자만 다른 별개 객체) ·
뷰 `customer_orders` · 시퀀스 `order_seq` · 함수 `order_total` · 프로시저 `refresh_stats` · 트리거 `orders_bi`(Orders) · 두 번째 스키마의 같은 이름 표 `customers`(PostgreSQL·MariaDB) · Oracle 전용 패키지 `order_pkg` · 식 인덱스(PostgreSQL `lower(email)`, Oracle `UPPER(email)`, MariaDB 없음).

## 4. DB별 결과 매트릭스

범례: 통과 = 자동 테스트 통과 · 미검증 = 실행하지 못함 · n/a = 해당 DB에 개념 없음

| 단계 (테스트) | PostgreSQL 18.6 | MariaDB 11.4.13 | Oracle |
|---|---|---|---|
| `GET /adapters`가 capability 노출(미지원 종류는 데이터) | 통과 | 통과 | 미검증 |
| 연결 테스트 + 서버 버전 + 비밀번호 비노출, 잘못된 비밀번호 = `AUTHENTICATION_FAILED` | 통과 | 통과 | 미검증 |
| 수집: 객체·종류·id가 공통 기대 + 명시적 delta와 일치 | 통과 | 통과 | 미검증 |
| 스키마 의미(같은 이름 표 두 스키마), 대소문자 구분 별개 객체, 인용 이름 `~XX` id | 통과 | 통과 | 미검증 |
| 열·주석(한글 포함)·복합 PK/FK 열 순서·자기 참조 FK·FK 없는 표 | 통과 | 통과 | 미검증 |
| 인덱스: unique·복합(순서)·식 인덱스 delta | 통과(식 인덱스 목록에서 빠짐, 아래 delta) | 통과(식 인덱스 없음) | 미검증 |
| 검색: 인용 혼합 대소문자 정확 일치, 공백 이름, 부분, 한글, 스키마·종류 범위 | 통과 | 통과 | 미검증 |
| 의미 검색(옵트인 후 동의어 발견, 어휘 일치가 우선, `semantic=0`은 제공자 미호출) | 통과 | 통과 | 미검증 |
| 의미·어휘 검색 격리: **백엔드 직접 호출**(scope=[A], B가 같은 스키마 이름·같은 객체 id에 더 좋은 어휘/벡터 일치를 가짐 → 모든 hit의 connectionId가 A) + HTTP 확인 / 권한 없는 연결 404·임베딩 안 함 / 옵트아웃 연결은 임베딩 안 함 | 통과 | 통과 | 미검증 |
| 모델 전환: 서버는 활성 모델만 사용, 새 모델은 별도 벡터로 재임베딩 | 통과 | 통과 | 미검증 |
| 제공자 장애 → 어휘 결과 + `semantic:"failed"` + `degraded` | 통과 | 통과 | 미검증 |
| 객체 상세 + 종류별 DDL (미지원 종류는 422 `UNSUPPORTED_CAPABILITY`) | 통과(트리거 = 422) | 통과(전 종류 200) | 미검증 |
| 미리보기: 표·뷰 200, 루틴·트리거·시퀀스 422 `UNSUPPORTED_CAPABILITY` | 통과 | 통과 | 미검증 |
| ERD: 복합 FK 에지(양쪽 열), 자기 참조, 고립 시드 유지, 같은 이름 두 스키마, 깊이 2, 저장된 다중 다이어그램 2개 | 통과 | 통과 | 미검증 |
| overlay(설명·태그·열 메모·가상 FK) → 원본 변경 후 재수집 → overlay 보존, 검색 색인 반영 | 통과 | 통과 | 미검증 |
| 권한 부족 | **실서버** `REVOKE SELECT`(소유자): 표는 수집에 남고 DDL 200, 미리보기 403 `PERMISSION_DENIED`, 드라이버 문구·호스트·비밀번호 없음 | **드라이버 주입**(1142)으로 실제 어댑터 분류 검증: DDL 403, 수집 실패 `PERMISSION_DENIED`(마지막 성공 수집 유지), 계정·IP·비밀번호 비노출 | 미검증 |
| 미지원 객체 = capability(오류·빈 결과와 구분) | 통과 (`package`는 `GET /adapters`의 `objectKinds`에 없음, 트리거 DDL은 `sourceKinds`에 없음) | 통과 (`package` 없음) | 미검증 |
| 드라이버·검색엔진 독립 (신규 어댑터 id + 가짜 SearchBackend, 정적 경계) | DB 무관 — `independence.acceptance.test.ts` 6건 통과 | 〃 | 〃 |

## 5. DB별 차이(deltas) — 테스트에 명시된 값

| 항목 | PostgreSQL | MariaDB | Oracle (코드 기준, 미검증) |
|---|---|---|---|
| catalog / schema | catalog = 접속 DB, schema = `pg_namespace` | catalog = 상수 `def`, schema = 데이터베이스 (연결의 "데이터베이스" 값은 기본 DB일 뿐, 수집은 계정이 읽을 수 있는 **모든** DB) | catalog = 서비스명, schema = 소유자(사용자) |
| 대소문자 | 인용하면 보존(`Orders`≠`orders`), 비인용은 소문자 | `lower_case_table_names`에 종속(테스트 서버 0: 구분) | 비인용은 대문자로 접힘(fixture는 전부 인용) |
| 인용 | `"..."` | `` `...` `` | `"..."` |
| 추가 객체 | 트리거 함수 `orders_bi_fn`(함수로 따로 수집) | 없음 | 패키지 `order_pkg` |
| 함수·프로시저 id | 오버로드 시그니처 포함 `function:S.order_total(integer,integer)`, `procedure:S.refresh_stats()` | `function:S.order_total` | `function:S.order_total` |
| 트리거 | id에 표 포함 `trigger:S.Orders.orders_bi`, `tableId` 있음 | `trigger:S.orders_bi`, `tableId` 없음 | `trigger:S.orders_bi` |
| 시퀀스 | `information_schema.sequences` | `TABLE_TYPE = SEQUENCE` (10.3+) | 지원 |
| 패키지 | 없음 | 없음 | 있음 |
| PK 이름 | `<table>_pkey` | `PRIMARY` | `SYS_C...`(생성됨) |
| 인덱스 id | `idx:S.<index>` (스키마 내 유일) | `idx:S.<table>.<index>` (표 내 유일), FK 지원 인덱스 `categories_parent_fk`가 자동 생성되어 목록에 나타남 | `idx:S.<index>` |
| 식 인덱스 | **목록에서 빠짐**(열을 이름 붙일 수 없어 건너뜀, DDL에는 있음) | 개념 없음 | 미검증(함수 기반 인덱스의 가상 열 처리 불명) |
| DDL 출처 | 카탈로그로 재구성(트리거 DDL **미지원**: 422) | `SHOW CREATE` (전 종류) | `DBMS_METADATA` (패키지 포함, 미검증) |
| 행 수 통계 | 분석 전이면 알 수 없음(자동 사용 상태 overlay 없음) | 빈 표도 `TABLE_ROWS=0`이라 첫 게시 때 자동 `inactive` overlay가 생김(수동 설명 저장은 그 버전을 `expectedVersion`으로 써야 함) | 미검증 |

### 이 매트릭스에서 Oracle 권한 테스트에 대해
Oracle ORA-00942/ORA-01031 → `PERMISSION_DENIED` 매핑은 서버도 제한 계정도 없어 **검증하지 않았다**. 스펙에는 `it.todo`로만 남아 있고(통과하는 빈 테스트가 아니다), 가짜 드라이버 단위 테스트(`packages/adapters`)만 존재한다.

### 수집 재시도 정책
스위트의 수집 헬퍼는 `QUERY_FAILED`만, 한 번만 재시도한다(공유 stage 서버에서 다른 테스트가 스키마를 만들거나 지우는 동안 카탈로그 쿼리가 실패하는 경쟁 상태에 대응). 개발 중 실제로 관찰된 적은 없다. 인증·권한·타임아웃 등 다른 코드는 첫 실패에서 바로 실패하고, 재시도는 로그에 남고 마지막 테스트가 실행당 최대 1회임을 단언한다. 변조 확인: 헬퍼가 모든 실패를 재시도하게 바꾸면 잘못된 비밀번호 테스트가 실패하고, 두 검색 백엔드의 연결 범위 조건을 제거하면 격리 테스트가 실패함을 확인했다.

## 6. 이번 작업에서 찾은 제품 문제와 수정

1. **`GET /adapters`가 capability를 주지 않음 → 미지원이 "빈 결과"와 구분되지 않음.** 예: PostgreSQL에서 `GET /objects?kind=package`는 200 + 빈 목록이고, 트리거 DDL은 눌러 봐야 422였다. `AdapterInfoDto.capabilities`(`objectKinds`, `sourceKinds`, `dataPreview`, `foreignKeys`, `indexes`)를 추가했다(테스트 `adminHttp.test.ts` 먼저 수정 → 실패 확인 → 구현). 웹 UI는 아직 이 값을 쓰지 않는다(후속).

## 7. 알려진 제약 (제품 동작이며 이번에 고치지 않음)

- **Oracle 전부 미검증.** 어댑터 SQL, `DBMS_METADATA` DDL, 패키지, 함수 기반 인덱스, ORA-00942/ORA-01031 권한 매핑은 가짜 드라이버 단위 테스트까지만. 수용 스펙은 `GPTDBA_TEST_ORACLE_URL`로 켜진다.
- PostgreSQL 식 인덱스(식만으로 된 인덱스)는 인덱스 목록에 없다. 섞인 인덱스(열 + 식)는 평범한 열만 보일 수 있다(카탈로그 조회가 `attnum > 0`만 사용).
- MariaDB 연결의 "데이터베이스" 값은 기본 DB일 뿐이다. 수집·검색 범위를 한 DB로 줄이려면 제외 규칙을 써야 한다.
- 권한 없는 연결은 403이 아니라 404로 보인다(존재 비노출). 의미 검색도 같은 규칙이며 질의는 임베딩되지 않는다.
- ERD `includeDisconnected=false`는 확장으로 붙은 고립 노드만 지우고 사용자가 고른 객체(시드)는 항상 유지한다.
- 정확 일치 검색은 대소문자를 구분하지 않는다(`ORDERS`는 `Orders`와 `orders` 둘 다 정확 일치). 대소문자만 다른 객체는 id로 구분된다.
- 권한 부족 검증의 한계: 스테이지 PostgreSQL 계정은 `CREATE ROLE` 불가 → 별도 권한 낮은 롤 대신 소유자 `REVOKE SELECT`로 실제 `42501`을 재현. MariaDB `gptdba_it`은 계정 생성·권한 제한 불가(어댑터 통합 테스트의 `mysql.user` 권한 사전 점검은 제한된 읽기 전용 계정으로 수행) → 드라이버 계층에서 1142 오류를 주입(실제 어댑터의 분류·익명화 경로는 그대로 실행). Oracle 없음.
- 스위트는 소스 DB 전체를 수집하므로 같은 서버에서 다른 `gptdba_test_*` 스키마를 만드는 테스트와 동시에 돌면 드물게 카탈로그 조회가 흔들린다(수집 재시도 3회, 제외 규칙으로 임베딩 범위는 고정).
- 의미 검색 유사도 하한·정밀도는 가짜 제공자(단어 주머니)로만 확인했다. 실제 모델 품질은 `npm run eval:semantic`의 범위.
