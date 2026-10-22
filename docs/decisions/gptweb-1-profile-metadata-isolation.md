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

## 후속
- Postgres 저장소 구현을 같은 port로 추가 (GPTWEB-1 연장, 웹 GPTWEB-17과 스키마 공유).
- extension.ts 명령 wiring 자체의 단위 테스트는 없음. 순수 helper와 서비스 테스트로 검증.
