# GPTWEB-3 추정 행 수와 사용 상태 분리

## 문제
- 행 수 표시가 `rowCount ?? 0`이라 통계 없음(Oracle `NUM_ROWS` NULL)과 실제 0이 똑같이 `0`으로 보였다.
- PostgreSQL은 `coalesce(n_live_tup, 0)`으로 통계 없음을 0으로 만들었다.
- 인덱싱 때 0행이면 무조건 inactive + `row없음`. 사용자가 직접 active로 바꾼 테이블도 재인덱싱하면 다시 inactive가 됐다.

## 결정 (사용자 확정: 자동 미사용 처리는 유지)
- `rowCount`는 통계 추정치, `undefined`는 미확인. `rowCountAnalyzedAt` 추가.
  - Oracle: `ALL_TABLES.NUM_ROWS`, `LAST_ANALYZED`.
  - PostgreSQL: `pg_stat_all_tables.n_live_tup`. `n_live_tup > 0`이거나 analyze/vacuum 기록이 있을 때만 값, 아니면 미확인(통계 리셋·파티션 부모의 가짜 0 방지). 수집 시각은 `greatest(last_analyze, last_autoanalyze)`.
- 표시(`src/core/rowCountPresentation.ts`): `0행 (통계 2026-10-01)`, `1 row`/`2 rows`, 미확인은 `행 수 미확인`. 날짜는 로컬 달력 기준.
- 사용 상태에 출처 `usageStatusSource: "auto" | "manual"`.
  - 인덱싱: manual은 건드리지 않음. auto/없음만 갱신: 0행 → inactive + `row없음`, >0 → active(오래된 `row없음` 비고 제거), 미확인 → 변경 없음.
  - 화면·명령에서 바꾸면 manual. 상세 저장에서 상태를 그대로 두면 auto 유지.
  - 레거시(출처 없음): inactive + 비고가 정확히 `row없음`이면 auto, 나머지는 manual. 처음 수정할 때 추정 출처를 저장해 비고 변경으로 판정이 뒤집히지 않게 함.

## 한계
- VS Code GUI 수동 확인 전. Postgres 통계 SQL은 실제 통계 행 대상 검증 없이 SQL 형태·매핑만 테스트.
- Oracle `LAST_ANALYZED`는 시간대 없는 값이라 드라이버가 로컬 시간으로 해석.
