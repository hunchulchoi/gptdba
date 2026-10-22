# GPTWEB-2 schema object 중심 도메인·스토어 API

## 문제
`TableMetadata`가 모든 객체 union의 별칭이고 `tables`/`listTables()`에 procedure·sequence·trigger가 섞였다. "table/view인가" 판별이 6곳에 중복됐다.

## 결정
- 도메인: `DatabaseMetadata.objects: SchemaObjectMetadata[]`. `TableMetadata = RelationalSchemaObjectMetadata`(table/view). `ErdGraph.nodes`는 관계형만.
- 판별은 `src/domain/schemaObjects.ts`의 guard(`isRelationalObject`, `isRelationalKind`, `isRoutineKind` …)로 통일.
- 레거시 스냅샷(`tables`)은 로드 시 `normalizeDatabaseMetadata`로 `objects` 변환(JSON·Postgres 공통). 저장은 `objects`만. 기존 Postgres 행은 재인덱싱 때 새 형식으로 교체.
- 스토어 API:
  - 공통: `listSchemaObjects({ schemaId, kinds })`, `getSchemaObject(id)`
  - 관계형 전용: `listRelationalObjects`, `getRelationalObject`, 컬럼·PK·FK·인덱스·키 컬럼·이웃 그래프·스키마 그래프·영향도. 비관계형 id는 빈 결과, 비관계형을 가리키는 FK는 모든 API에서 일관되게 무시.
  - `listTables`/`getTable` 제거. 검색은 모든 kind 유지.
- Capability: `DbAdapter.capabilities = { objectKinds, sourceKinds, dataPreview, foreignKeys, indexes }`. 판정 helper는 `src/core/objectCapabilities.ts`.
  - Oracle: 7종 전부, source 7종 전부.
  - PostgreSQL: package 제외 6종, source에서 trigger 제외(조회 SQL 없음).
  - 트리는 어댑터가 지원하는 kind 그룹만 표시. 데이터 미리보기는 관계형 + `dataPreview`, DDL은 `sourceKinds` 포함일 때만.
  - capability가 없는 어댑터는 "알 수 없음"으로 보고 숨기지 않음(MariaDB 추가 시 GPTWEB-21에서 선언).

## 한계
- 상세 화면은 검색/명령 팔레트로 비관계형 객체도 열 수 있음. 이때 ERD는 빈 그래프.
- VS Code GUI 수동 확인 전.
- 테스트 파일 타입 검사는 프로젝트 tsconfig 밖. 기존 타입 부채 46건 남음(이번 변경 전 51건).
