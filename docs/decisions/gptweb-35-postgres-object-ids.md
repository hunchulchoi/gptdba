# GPTWEB-35 PostgreSQL 어댑터 객체 id 충돌 수정

## 문제
PostgreSQL에서 FK 제약·트리거 이름은 테이블 단위로만, 함수 이름은 인자 시그니처 단위로만 유일하다. 기존 id(`fk:s.c`, `trigger:s.n`, `function:s.n`)는 이를 구분하지 못해 같은 이름의 FK가 컬럼이 섞인 하나로 병합되고, 오버로드 함수와 동명 트리거는 첫 행만 남았다.

## 새 id 형식
| 종류 | 이전 | 이후 |
|---|---|---|
| FK | `fk:s.constraint` | `fk:s.table.constraint` (s·table은 소스 테이블) |
| 트리거 | `trigger:s.name` | `trigger:s.table.name` |
| 함수/프로시저 | `function:s.name` | `function:s.name(type1,type2)`, 인자 없음은 `name()` (규칙은 아래) |
| PK / 인덱스 | `pk:s.name`, `idx:s.name` | 변경 없음 |

세그먼트는 기존 `escapeMetadataIdSegment`로 이스케이프한다. `public` 생략 규칙은 table/column에만 적용되며 위 id들은 기존처럼 항상 스키마를 포함한다.

## 시그니처 규칙 (최종)
- **인자 범위**: IN / INOUT / VARIADIC만 포함한다. OUT과 TABLE 컬럼은 제외한다. `proallargtypes`/`proargmodes`에서 걸러내고, `proallargtypes`가 null이면 `proargtypes` 전체를 IN으로 본다. `proargtypes`만 쓰면 프로시저의 OUT 인자가 PG14부터 들어가고 PG11–13에는 없어서 서버 업그레이드 때 id가 바뀐다. 이 규칙은 PostgreSQL의 identity argument 의미와 같고 버전과 무관하다.
- **타입 이름**: SQL이 인자당 원소 하나인 `text[]`(`signature_types`)를 돌려준다. 타입 이름은 `format_type(oid, null)`이며, 인자 이름은 넣지 않는다.
- **search_path 독립**: 루틴 수집 쿼리와 루틴 `getObjectSource`는 `begin read only` + `set local search_path = pg_catalog, pg_temp` 트랜잭션 안에서 실행한다. 그러면 `format_type`이 카탈로그 밖의 모든 타입을 스키마로 한정한다(`public.mytype`, `integer[]`, `public."a, b"`). 직접 `nspname || typname`을 이어 붙이는 방식보다 배열·인용·별칭 처리를 PostgreSQL에 맡길 수 있어 택했다. 관계 DDL(`pg_get_viewdef`)은 세션 search_path 기준 출력이 맞으므로 이 트랜잭션을 쓰지 않는다.
- **id 조립**: 타입 이름 하나하나를 `escapeMetadataIdSegment`로 이스케이프해 `,`로 잇는다. 합쳐진 문자열을 나누거나 치환하지 않는다. 그래서 도메인 `"a, b"`와 `"a,b"`는 서로 다른 id가 된다.
- **메타데이터·요청**: `signature`는 `string[]`(`RoutineSchemaObjectMetadata.signature`, `DbObjectSourceRequest.signature`)이며 바인드 파라미터 `text[]`로 전달한다. 빈 배열은 인자 없음이다.
- **가시성**: `pg_has_role(proowner,'USAGE') or has_function_privilege(oid,'EXECUTE')`. EXECUTE를 회수해도 소유자 쪽 루틴이 보이는 `information_schema.routines`의 동작을 유지한다.

예: `function:s.usetype(~s~2Emytype,~s~2Emytype~5B~5D)`, 프로시저 `p(IN a int, OUT b int)`는 `procedure:s.p(integer)`.

## PK / 인덱스를 바꾸지 않은 이유
PostgreSQL에서 PK 제약과 인덱스 이름은 관계(relation) 네임스페이스를 공유해 스키마 안에서 유일하다. 모호함이 없으므로 바꾸지 않았다. 테이블을 넣으면 MariaDB 형식과 모양은 맞지만 오버레이/검색 key 마이그레이션 대상만 늘어나고 얻는 정확성이 없다. MariaDB가 테이블을 넣은 이유는 PK 이름이 항상 `PRIMARY`이고 인덱스 이름이 테이블 단위로만 유일하기 때문이며, 이 사정은 PostgreSQL에 없다.

## 도메인·포트 변경
- `RoutineSchemaObjectMetadata.signature?`: 오버로드 구분자(타입 이름 배열, 빈 배열 = 인자 없음).
- `TriggerSchemaObjectMetadata.tableId?`: 트리거가 걸린 테이블.
- `DbObjectSourceRequest.signature?`: `getObjectSource`가 특정 오버로드를 고른다.

## getObjectSource
루틴은 `(schema, name, kind, signature)`를 바인드 파라미터로 받아 oid를 찾는다. 시그니처가 없고 이름이 오버로드되어 있으면(후보 2개 이상) `InvalidArgumentError`로 거절하며, 이름만으로 첫 행을 고르지 않는다. 오버로드되지 않은 루틴은 시그니처 없이도 조회된다. 관계와 루틴을 각자 카탈로그에서만 찾도록 분리해, 같은 이름의 테이블이 함수 조회에 섞이던 문제도 함께 없앴다. 함수는 `prokind='f'`, 프로시저는 `'p'`만 본다.

## 수집 쿼리
루틴은 `information_schema.routines` 대신 `pg_proc`(`prokind in ('f','p')`)에서 oid당 한 행으로 읽는다. 트리거는 `information_schema.triggers`의 `event_object_table`을 함께 읽고 `distinct`로 다중 이벤트 행을 합친다.

## 키 마이그레이션
저장된 key는 현재 동결된 확장의 JSON overlay뿐이다. 웹 저장소(GPTWEB-17)는 아직 구현 전이므로 DB 마이그레이션은 없고, 순수 함수 `migrateLegacyPostgresObjectKey(oldKey, metadata)`(`packages/adapters/src/postgresObjectKeyMigration.ts`)를 제공한다.

| 결과 | 의미 |
|---|---|
| `unchanged` | key가 최신 수집에 그대로 존재 |
| `migrated` | 구형 `fk`/`trigger`/`function`/`procedure` key가 새 id 정확히 하나로 대응 |
| `ambiguous` | 후보 여러 개(`candidates`). 추측하지 않는다 |
| `missing` | 대응하는 객체 없음 |

**GPTWEB-17 레거시 가져오기 도구는 모든 `object_key`를 이 함수로 변환해야 한다.** `ambiguous`/`missing`은 충돌 보고서에 남긴다. table/column/pk/idx/sequence key는 id가 같으므로 영향이 없다.

## 테스트
- 단위: 오버로드·동명 트리거·동명 FK 분리, pk/idx 유지, 소스 조회 파라미터, 마이그레이션 헬퍼.
- 실 DB(`GPTDBA_TEST_DATABASE_URL`): 임시 스키마에 같은 이름 FK 2개, 오버로드 함수 2개, 같은 이름 트리거 2개를 만들어 id·컬럼·각 오버로드 소스를 확인.
