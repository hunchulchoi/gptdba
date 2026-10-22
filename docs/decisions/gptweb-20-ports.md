# GPTWEB-20 DB 조회·검색 확장 포트와 등록 구조

## 결정
- 포트는 `packages/core`(IDE 중립, fastify/react/vscode/fs 금지), DB 드라이버 구현은 `packages/adapters`.
- `DatabaseAdapter`: `(ConnectionSpec, Credentials, OperationContext)` 시그니처. `testConnection`(실패는 `{ok:false}`, 타임아웃·취소는 throw), `getServerInfo`, `collect`, 선택 `getObjectSource`/`previewData`. 지원 여부는 `capabilities`로 선언하고, 선언 밖 호출은 `UnsupportedCapabilityError`.
- `AdapterRegistry`: 중복 id 거부, `require`는 `UnknownAdapterError`. `createDefaultAdapterRegistry()`가 oracle·postgres를 동등하게 등록. 새 DB = 어댑터 구현 + `register` (MariaDB는 GPTWEB-21).
- `MetadataRepository.forConnection(id)`: 연결 격리, 모든 결과 `{connectionId, collectionId, data}`. `collectionId` 생략 시 최신 수집, 없으면 `NotFoundError`. `saveCollection`은 원자 게시, 같은 수집 id 재저장은 `VersionConflictError`. 비관계형 id는 관계형 전용 쿼리에서 빈 결과(GPTWEB-2 규칙 유지).
- `OverlayRepository`: 인터페이스만(GPTWEB-11). `expectedVersion` 불일치 시 `VersionConflictError`.
- `SearchBackend`: 문서 키 `(connectionId, objectId)` upsert. `scope`(서버가 주입하는 신뢰 값)를 후보 생성 단계에서 적용하며 빈 `connectionIds`는 결과 없음. 도메인 `SearchQuery`와 이름 충돌을 피해 `ScopedSearchQuery`로 명명.
- `SearchService`: 모드별 첫 지원 백엔드에 위임, `(connectionId, objectId)`로 중복 제거·reason 병합, 점수는 백엔드 응답 내 최대값 기준 (0,1] 정규화 후 exact > partial > semantic 순이며, 객체 점수는 우승 모드를 가진 히트의 점수만 쓰고 동점은 (connectionId, objectId)로 깬다. semantic 실패는 어휘 검색으로 강등하고 `degraded`에 표시. 취소·타임아웃은 강등하지 않고 전파. 병합 페이징은 앞에서부터 다시 읽으므로 상위 1000건까지이며, 모든 백엔드 호출은 페이지와 무관하게 항상 1000건을 요청해 순위가 페이지 크기에 의존하지 않는다(커서 안정). 검색 전체에 하나의 데드라인(`withOperationContext`)을 적용하고 백엔드에는 파생 signal만 전달한다(폴백 포함).
- 오류는 안정적인 `code`를 가진 `GptdbaError` 계열. `withOperationContext`가 타임아웃·취소를 강제하고, 드라이버가 멈춰도 즉시 거절한다. 연결 오류(`ConnectionFailedError`)와 쿼리 실행 오류(`QueryFailedError`, code `QUERY_FAILED`)의 메시지는 비밀번호(원문·URL 인코딩 변형)·`password=`/`pwd=` 파라미터·`user:pass@` 자격증명을 마스킹하고 원본 오류 객체를 보관하지 않으며 드라이버 오류 코드(SQLSTATE, ORA-xxxxx)만 `causeCode`로 남긴다. 타임아웃·취소는 abort 리스너보다 먼저 타입 오류로 거절한다. 연결 획득은 `timeoutMs`로 드라이버 connect timeout을 설정하고, 취소 후 늦게 도착한 연결은 SQL 없이 닫는다.

## 계약 테스트 (`@gptdba/core/testing`)
`describeDatabaseAdapterContract`, `describeMetadataRepositoryContract`, `describeSearchBackendContract`. 키트는 CJS로 빌드되어 vitest를 import할 수 없으므로 vitest 전역(`globals: true`)을 쓴다. 사용하는 워크스페이스는 vitest 설정에서 `globals: true`가 필요하다.

## 어댑터 변경점 (루트 동결 사본 대비)
- PostgreSQL 인덱스 쿼리에서 `pg_toast` 스키마 제외. 이전에는 TOAST 테이블 인덱스가 존재하지 않는 테이블/컬럼을 가리키는 고아 항목으로 수집되었다(실 DB 계약 테스트에서 발견).
- PostgreSQL trigger/package, DDL 미지원 kind의 `getObjectSource`는 빈 문자열 대신 `UnsupportedCapabilityError`.
- 드라이버는 생성자 주입(`createClient`, `loadDriver`)으로 테스트에서 대체.
