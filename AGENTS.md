GPTDBA. 모든 작업은 아래 프로세스를 따른다.

@/Users/hunchulchoi/.codex/RTK.md
@/Users/hunchulchoi/.codex/CAVEMAN.md

## 0. 아키텍처 원칙

- VS Code 전용 API는 extension/adapter 계층에 가둔다. domain/core/services/store는 JetBrains 플러그인에서도 재사용할 수 있게 IDE 중립 인터페이스로 설계한다.
- 새 기능은 먼저 IDE 중립 port/interface를 고려하고, VS Code 구현은 얇은 wrapper로 붙인다.
- DB 메타데이터 모델은 table 전용 이름으로 확장하지 말고 schema object 기준으로 추상화한다. type별 구조 차이는 domain 타입/스토어 API에서 드러나게 한다.
- 당분간 DB 기능 확장은 Oracle을 우선한다. PostgreSQL은 기존 동작 유지 수준으로 다루고, 새 Oracle 기능 때문에 core 추상화가 깨지지 않게 한다.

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

### Plane (프로젝트 `GPTDBA Web`, ID는 `.env`의 `$PLANE_PROJECT`)

```bash
plane pages list -p $PLANE_PROJECT
plane pages update -p $PLANE_PROJECT PAGE_ID --file docs/FILE.md
plane comments add -p $PLANE_PROJECT -i ISSUE_ID "작업 내용 요약"
plane issues update -p $PLANE_PROJECT ISSUE_ID --state STATE_ID
```

- 이슈 착수 시 `In Progress`, 커밋 후 코멘트(커밋 해시·요약) + `Done`
- 모듈: M1 기반 / M2 키오스크 / M3 관리자(제외) / M4 품질·배포·문서
- 상태 ID: `plane states -p $PLANE_PROJECT`
- 페이지: 기획서 `ed348cf0-0e39-4314-9811-832e5cfb3407` (docs/PLAN.md), 설계 문서 `398f3ce3-df88-456a-a69f-ccbcd70a5868` (docs/DESIGN.md)

## 4. 검수

개발 후 리뷰 필요 여부를 판단해 다른 에이전트에게 리뷰를 받는다.

## 5. Sub-agent 위임·감독

- 메인 에이전트는 계획·감독·검증 담당. 구현·탐색·리뷰는 sub-agent에 위임
- 단순·기계적 작업(탐색, 1~2파일 수정) → haiku
- 일반 구현·테스트 작성 → sonnet
- 독립 구현·교차 리뷰 → codex (`codex exec "<작업>"`)
- 위임 시 범위·완료조건·테스트 명령 명시. 결과는 메인이 diff 확인 + 테스트 재실행 후 승인
- sub-agent 결과를 검증 없이 커밋 금지
