# GPTWEB-25 객체 의존성 수집·그래프

- 상태: 구현됨 (브랜치 `feat/gptweb-25-dependencies`)
- 근거: GPTWEB-2(schema object 모델), GPTWEB-20(어댑터 capability), GPTWEB-17(수집 단위 저장)
- 완료 기준: "이 테이블을 쓰는 view/procedure" 조회, 객체 상세·ERD에 의존성 표시, DB별 지원 범위를 capability 매트릭스에 명시
- 후속 연계: AI 분류 근거(GPTWEB-32~34). 그래서 출처(`catalog`/`parsed`)를 간선마다 저장한다.

## 1. 모델 (core)

- `ObjectDependencyMetadata { id, sourceObjectId, targetObjectId, origin }`: source가 target을 **사용**한다.
  - 예: 뷰 → 테이블, 트리거 → 테이블·함수, 루틴·패키지 → 테이블·루틴, 테이블 → 시퀀스(기본값).
- `origin`
  - `catalog`: DB가 추적하는 의존성. Oracle `ALL_DEPENDENCIES`, PostgreSQL `pg_depend`/`pg_rewrite`/`pg_trigger`.
  - `parsed`: 정의 텍스트에서 추출한 의존성. 동적 SQL은 놓치고, 같은 이름의 토큰을 잘못 읽을 수 있다. 화면에는 "추정"으로 표시한다.
- `DatabaseMetadata.dependencies?`: 값이 없으면 의존성을 수집하지 않은 것이다(이전 수집, 레거시 import). 빈 배열("없음")과 구분한다.
- `normalizeDependencies(edges, objectIds)`
  - 양 끝이 이번 수집에 있는 간선만 남긴다. 제외 규칙이나 미수집 스키마를 가리키는 간선은 버린다.
  - 자기 참조를 버린다.
  - 같은 쌍은 하나만 남기고, `catalog`를 `parsed`보다 우선한다.
  - id는 `dep:<source>-><target>`이고 id 순으로 정렬한다.
  - 저장소는 저장 직전에 반드시 이 함수를 거친다.
- capability: `dependencies: { catalog: kind[], parsed: kind[] }`. 바깥 방향 의존성을 수집하는 객체 종류다. 매트릭스 문서에 행으로 나온다.

## 2. DB별 수집

| DB | catalog | parsed | 비고 |
|---|---|---|---|
| Oracle | view·procedure·function·package(+body)·trigger → `ALL_DEPENDENCIES` | — | `PACKAGE BODY`는 package 객체로 접는다. SYNONYM·PUBLIC·SYS 대상은 미수집이라 버린다. 실제 서버 미검증 |
| PostgreSQL | view(`pg_rewrite`→`pg_depend`: 테이블·뷰·함수), trigger(대상 테이블, `tgfoid` 함수), table → sequence(기본값·identity·owned), SQL 표준 본문 함수(PG14+ `BEGIN ATOMIC`) | function·procedure 본문(PL/pgSQL 등 `prosrc`) | 본문 파싱은 문자열·주석을 제거한 뒤 식별자를 수집 객체 이름과 맞춘다 |
| MariaDB | trigger → 테이블(`information_schema.TRIGGERS`) | view(`VIEWS.VIEW_DEFINITION`, `db`.`name`으로 정규화돼 있음), procedure·function(`ROUTINES.ROUTINE_DEFINITION`) | 11.4에는 `VIEW_TABLE_USAGE`가 없어 뷰도 parsed다 |

파싱 규칙(`extractReferencedObjects`, core 순수 함수)
- 주석(`--`, `/* */`, `#`는 MariaDB만), 문자열 리터럴(`'...'`)을 제거한다.
- 식별자 토큰을 읽는다. 따옴표 식별자(`"x"`, `` `x` ``)는 대소문자를 보존하고, 일반 식별자는 DB 규칙대로 접는다. PG는 소문자, Oracle은 대문자, MariaDB는 원문 그대로 두되 비교는 대소문자를 무시한다.
- 해석 순서
  1. `schema.name`은 정확히 일치하는 수집 객체로 해석한다.
  2. 단독 `name`은 같은 스키마의 객체로 해석한다.
  3. 같은 스키마에 없으면 모든 스키마에서 찾아, 정확히 하나일 때만 해석한다. 모호하면 버린다.
- 대상 종류: table·view·sequence·function·procedure·package. 트리거는 참조 대상이 될 수 없으므로 제외한다.

## 3. 저장 (migration 0003, 스키마 버전 3)

- `object_dependencies(connection_id, collection_id, source_object_key, target_object_key, origin)`
  - PK: `(connection_id, collection_id, source_object_key, target_object_key)`
  - 양 끝은 `schema_objects` 복합 FK이고 `on delete cascade`다.
  - `target_object_key` 역방향 인덱스를 둔다.
- `collections.dependency_count int`: null이면 의존성을 수집하지 않은 수집이다(`collected: false`).

## 4. 서버 API

- `GET /api/v1/connections/:cid/objects/:oid/dependencies?depth=1..3&collection=`: read 권한이 필요하고, 낯선 사용자에게는 404를 돌려준다.
  - 응답: `ObjectDependenciesResponse`.
  - `uses`: 직접 사용하는 객체.
  - `usedBy`: 이 객체를 사용하는 객체. `depth`까지 너비 우선으로 찾고, 각 객체는 가장 얕은 깊이로 한 번만 넣는다. `viaObjectId`가 붙고 상한은 500이다(`truncated`).
  - `support`: 이번 수집의 `collected`와 어댑터의 `catalogKinds`/`parsedKinds`.
  - 모든 읽기는 한 `readSnapshot` 안에서 한다.
- ERD 그래프 `edgeSources`에 `dependency`를 추가한다. 그려진 노드 사이의 의존성 간선만 표시하고(`kind: "dependency"`, `label` = origin), 의존성 방향으로 확장하지는 않는다.
- 관리 API의 어댑터 capability DTO에 `dependencies`를 추가한다.

## 5. 웹

- 객체 상세에 "의존성" 탭을 둔다.
  - "이 객체가 사용하는 객체"와 "이 객체를 사용하는 객체"(깊이 1·2·3 선택)를 보여 준다. 종류 배지와 객체 링크를 붙이고, `parsed`에는 "추정" 배지와 툴팁을 단다.
  - 깊이가 2 이상이면 "경유 X"를 표시한다.
  - `collected=false`이면 "이 수집에는 의존성 정보가 없습니다. 다시 수집하면 표시됩니다"라고 안내한다.
  - 이 객체 종류를 어댑터가 수집하지 않으면 "이 DB에서는 <종류>의 의존성을 수집하지 않습니다"라고 안내한다.
- ERD에는 간선 토글 "의존성"을 두고, 점선과 다른 색으로 그린다.

## 6. 범위 밖과 한계

- 스키마 diff(GPTWEB-23)는 의존성 변화를 비교하지 않는다. 환경 비교와 알림(27·30)에서 다룬다.
- 동적 SQL(`EXECUTE`, `EXECUTE IMMEDIATE`)은 놓친다.
- 미수집 스키마나 DB 링크를 가리키는 참조는 버린다.
- 열 단위 의존성은 다루지 않는다.
- 의존성 방향으로 ERD를 확장하지 않는다.

## 7. 구현 메모·검증 결과

**해석기 동작 (설계와 다르거나 구체화한 부분)**
- 같은 스키마에 이름이 같은 루틴 오버로드가 여럿이면, 이름만으로는 시그니처를 알 수 없어 오버로드 전부를 대상으로 연결한다. 오버로드가 아닌 동명 객체가 둘 이상이면 모호하다고 보고 버린다.
- `별칭.열` 형태는 `별칭`을 단독 이름으로 다시 해석한다. 그래서 `orders.id`, `pkg.proc`도 연결된다.
- MariaDB에서 `lower_case_table_names=0`이면 대소문자만 다른 테이블이 함께 있을 수 있다. 이때는 대소문자를 무시하고 비교했을 때 여러 개가 맞으면 철자가 정확히 같은 객체를 고른다.
- codex 리뷰를 반영해 PostgreSQL의 백틱 연산자, `E'…'` 이스케이프 문자열, 중첩 블록 주석, 점(`.`) 주변의 공백·주석을 처리한다. MariaDB에서는 `--` 뒤에 공백이 있을 때만 주석으로 본다. 어떤 입력에서도 스캔 커서가 반드시 앞으로 나아가게 했다.

**PostgreSQL**
- identity 시퀀스는 `information_schema.sequences`에 나오지 않아 수집 대상이 아니다. 그래서 테이블 → identity 시퀀스 간선도 없다. serial과 `nextval` 기본값은 연결된다.
- materialized view는 수집 대상이 아니라 간선이 없다.
- 카탈로그 간선은 OID를 그대로 비교하지 않고 객체 id로 바꾼 뒤 정규화한다.

**Oracle**
- `ALL_DEPENDENCIES`에서 `referenced_link_name is null`인 행만 쓰고, PUBLIC·SYS·SYSTEM 대상은 제외한다. 실서버에서는 검증하지 않았다.

**MariaDB**
- 뷰·루틴 정의가 계정에 보이지 않으면(`VIEW_DEFINITION`/`ROUTINE_DEFINITION` 권한), 그 객체에는 parsed 간선이 생기지 않는다.

**서버**
- 의존성 요약을 일괄로 읽기 위해 `ConnectionMetadataReader.getSchemaObjects(ids)`를 추가했다.
- 제외 규칙(`filterMetadataByExclusionRules`)이 제외된 객체에 닿는 간선도 지운다.
- 권한·연결·어댑터 조회는 스냅샷을 열기 전에 끝낸다. 스냅샷 안에서 풀 클라이언트를 두 개 잡으면 데드락이 날 수 있기 때문이다.
- 경유 경로가 여럿이면 id가 가장 작은 `via`를 고른다.
- ERD 의존성 간선은 양 끝이 모두 그려진 table·view일 때만 표시한다.

**성능**
- pos_scm(객체 30개)을 읽기 전용으로 수집했다. 수집 시간은 약 540ms에서 약 570ms로 늘었다.
- 간선은 29개이고 모두 catalog다: 뷰 → 테이블 25, 뷰 → 뷰 3, 테이블 → 시퀀스 1.

**덤으로 고친 것**
- `collectorHttp` 테스트의 두 번째 인스턴스가 고정 시계 대신 실제 시계를 쓰고 있었다. 실제 날짜가 세션 유휴 시간을 넘기자 401로 깨지는 시한폭탄이었고, 고정 시계를 공유하게 고쳤다.
