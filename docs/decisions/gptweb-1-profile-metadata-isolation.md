# GPTWEB-1 프로필별 메타데이터 스냅샷 격리

## 문제
모든 DB 프로필이 `.gptdba/metadata.json` 하나를 공유했다. A를 인덱싱한 뒤 활성 프로필을 B로 바꾸면 트리·검색·ERD·상세·DDL·미리보기가 A 메타데이터를 B로 표시했다.

## 결정
- IDE 중립 port `ProfileMetadataStores.forProfile(profileId)` (`src/store/metadataStore.ts`). 모든 소비자는 profileId로 저장소를 얻는다.
- JSON 구현 `JsonProfileMetadataStores`: `<root>/profiles/<encoded profileId>/metadata.json`. profileId는 `encodeURIComponent` + `.` 이스케이프로 경로 밖 탈출 차단.
- 소유권: 스냅샷에 `profileId` 기록. 다른 프로필 파일을 읽으면 `MetadataProfileMismatchError` → UI는 미인덱싱으로 처리.
- 저장은 임시 파일 + rename(원자적). 레거시 공유 파일은 run id `index:<profileId>:<ts>`가 일치하는 프로필에만 1회 복사, 원본 보존. 이전 실패 시 다음 로드에서 재시도.
- 명령 범위: 트리 노드에서 실행하면 노드 profileId, 아니면 활성 프로필(`resolveCommandProfileId`, `src/core/profileScope.ts`). 명령 시작 시 profileId를 한 번 확정해 store·ErdService·overlay·패널 콜백에 전달한다. 열린 상세 패널은 열 때의 프로필을 유지한다.
- 인덱싱: `DatabaseIndexingService.indexProfile(profileId)` 추가. 비밀번호도 확정된 profileId로 조회한다.

## PostgreSQL 저장소
- 같은 port의 구현 `PostgresProfileMetadataStores` (`src/store/postgres/`). 조회 로직은 `SnapshotMetadataStore`로 JSON과 공유.
- 스키마 `gptdba`: `schema_migrations`, `ingestion_runs`(수집 이력, 후속 diff용), `metadata_snapshots`(profile_id PK, metadata jsonb). 모든 쿼리 `profile_id = $1`. 스키마명은 정규식 검증 후 quote.
- 마이그레이션은 트랜잭션 + `pg_advisory_xact_lock`, `lock_timeout 10s`, `statement_timeout 30s`. 멱등.
- 저장은 run insert + snapshot upsert 한 트랜잭션. 다른 프로필의 run id 재사용 거부.
- 캐시: 로드마다 `run_id@updated_at` 확인 후 바뀐 경우만 jsonb 재조회(다른 창의 재인덱싱 반영).
- 미인덱싱은 `MetadataNotIndexedError`(code `ENOENT`), 공용 `isMetadataNotIndexedError`로 UI가 동일 처리.
- 선택: `GPTDBA: 메타데이터 DB 설정`(`gptdba.configureMetadataDatabase`)이 연결 문자열을 검증·마이그레이션 후 SecretStorage에 저장. 시작 시 있으면 Postgres, 없거나 실패하면 JSON + 경고. 변경은 창 다시 로드 후 적용. 에러 문구는 `describePostgresError`로 연결 문자열·사용자·비밀번호 제거.
- `activate()`는 동기 유지, `DeferredProfileMetadataStores`가 선택 완료까지 호출을 대기시킴. `deactivate()`에서 pool 종료.
- 테스트: JSON/Postgres 공통 계약 테스트. Postgres 테스트는 `GPTDBA_TEST_DATABASE_URL` 있을 때만, 임시 스키마 `gptdba_test_*` 생성 후 삭제.

## 한계·후속
- overlay(설명·태그·가상 FK)는 아직 로컬 JSONL. Postgres 이전은 GPTWEB-11/17.
- 기존 JSON 스냅샷은 Postgres로 자동 이전하지 않음. Postgres 전환 후 재인덱싱 필요.
- extension.ts 명령 wiring과 VS Code GUI는 수동 검증 전. 순수 helper·서비스·저장소 테스트로 검증.
- stage 서버에 pgvector 미설치. 의미 검색(GPTWEB-17~19) 전에 관리자 설치 필요.
