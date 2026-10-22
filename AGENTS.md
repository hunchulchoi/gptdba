GPTDBA. 모든 작업은 아래 프로세스를 따른다.

@/Users/hunchulchoi/.codex/RTK.md
@/Users/hunchulchoi/.codex/CAVEMAN.md

## 0. 아키텍처 원칙

- 제품 목표: 팀 공용 웹 DB 메타데이터 허브(GPTDBA Web). 기존 VS Code 확장 코드는 참고 자산이며, 유지·수정·재작성은 웹 적합성·정확성·유지 비용 기준으로 판단한다.
- Oracle·PostgreSQL·MariaDB를 동등한 1차 지원 대상으로 한다. DB별 차이는 capability 매트릭스로 명시하고, 특정 DB 기능 때문에 core 추상화를 깨지 않는다.
- 계층: DatabaseAdapter(연결·수집·DDL) / MetadataRepository(정규화 메타데이터·수집 버전·overlay) / SearchBackend(인덱스·검색). registry/DI로 추가하고 core/UI는 구체 구현에 의존하지 않는다.
- 스택: Node/TypeScript + Fastify 서버, React + Vite 웹, npm workspaces 모노레포(`packages/core`, `packages/adapters`, `apps/server`, `apps/web`). 근거는 `docs/decisions/gptweb-5-web-architecture.md`.
- `packages/*`에 Fastify·React·VS Code·`fs` API를 넣지 않는다. 향후 IDE 클라이언트(VS Code·JetBrains)는 웹 API를 쓰는 얇은 클라이언트로 붙인다.
- DB 메타데이터 모델은 table이 아닌 schema object 기준으로 추상화한다. kind별 차이는 domain 타입과 repository API에서 드러낸다.
- DB 메타데이터와 사용자 overlay(설명·태그·가상 FK)를 분리한다. 재수집해도 overlay는 보존한다.
- 앱 저장소는 PostgreSQL + pgvector + pg_trgm. DB 접속은 서버에서 수행하고 비밀번호는 브라우저로 보내지 않는다. 권한·프로필 필터는 검색 후보 생성 단계에서 적용한다.
- 기존 VS Code 확장(루트 `src/`)은 동결한다. 새 기능은 웹에만 추가하고, 모듈은 패키지로 옮긴 뒤 확장은 폐기한다(후속 GPTWEB-15에서 얇은 IDE 클라이언트로 재작성).

## 1. TDD 필수

- 실패하는 테스트 먼저 작성 → 구현 → 리팩토링 (Red-Green-Refactor)
- 새 기능, 버그픽스 모두 테스트부터. 테스트 없는 구현 코드 커밋 금지
- 테스트 통과 확인 후에만 다음 단계 진행

## 2. 커밋 규칙

- 체크포인트(논리적 작업 단위 = Plane 이슈 1개)마다 커밋
- 커밋 시점: 테스트 통과 + 해당 단위 기능 동작 확인 후
- Conventional Commits 형식 (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore:`)

## 3. 문서화 — 작업 완료 시마다 갱신

### docs/

- `docs/` 에 변경 사항·설계 결정 문서화. 기획서는 `docs/PLAN.md`

### Plane (프로젝트 `GPTDBA`, ID는 `.env`의 `$PLANE_PROJECT`)

```bash
plane pages list -p $PLANE_PROJECT
plane pages update -p $PLANE_PROJECT PAGE_ID --file docs/FILE.md
plane comments add -p $PLANE_PROJECT -i ISSUE_ID "작업 내용 요약"
plane issues update -p $PLANE_PROJECT ISSUE_ID --state STATE_ID
```

- 이슈 착수 시 `In Progress`, 커밋 후 코멘트(커밋 해시·요약) + `Done`
- 모듈: 01 기반 안정화 / 02 웹 백엔드·접근 제어 / 03 웹 MVP·팀 문서화 / 04 검증·배포·후속 확장 (`plane modules list -p $PLANE_PROJECT`)
- 상태 ID: `plane states -p $PLANE_PROJECT`
- 페이지 (`plane pages list -p $PLANE_PROJECT`):
  - 01 제품 방향·웹 MVP 범위 `51ecbc70-444a-4718-a406-5528fca26f72`
  - 02 현행 분석·개선 방향·재사용 판단 기준 `50943a21-2b62-4601-9cd5-2e27b387d694`
  - 03 단계별 로드맵·작업 순서 `0024b28b-8160-4d62-9537-8f3b6507a576`
  - 04 핵심 기능·MVP 사용자 흐름 `a2b6140b-f1c9-4cea-abf1-81836097ed71`

## 4. 검수

개발 후 리뷰 필요 여부를 판단해 다른 에이전트에게 리뷰를 받는다.

## 5. Sub-agent 위임·감독

- 메인 에이전트는 계획·감독·검증 담당. 구현·탐색·리뷰는 sub-agent에 위임
- 단순·기계적 작업(탐색, 1~2파일 수정) → haiku
- 일반 구현·테스트 작성 → sonnet
- 독립 구현·교차 리뷰 → codex (`codex exec "<작업>"`)
- 위임 시 범위·완료조건·테스트 명령 명시. 결과는 메인이 diff 확인 + 테스트 재실행 후 승인
- sub-agent 결과를 검증 없이 커밋 금지
