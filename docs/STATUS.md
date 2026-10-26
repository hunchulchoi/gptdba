# GPTDBA Web — 진행 현황·인수인계 (2026-10-23)

새 환경/세션에서 이어서 작업할 때 이 문서부터 읽는다. 규칙은 `AGENTS.md`, 설계 근거는 `docs/decisions/`.

## 1. 한 줄 요약
VS Code 확장(동결)에서 팀용 웹 서비스로 전환 완료, **MVP(1~13, 16~23, 37) 끝 · 운영 배포 중**(https://gptdba.devfor.link). 웹만으로 사용자·연결·권한·수집·탐색·편집·하이브리드 검색·다중 ERD·수집 간 스키마 변경(GPTWEB-23)·**객체 의존성(GPTWEB-25)**·**정의서 내보내기(GPTWEB-24)**·**AI 에이전트용 MCP 서버와 개인 API 토큰(GPTWEB-26, `docs/runbooks/mcp.md`)**·**패스키 로그인(GPTWEB-38)**·**환경 간 스키마 비교(GPTWEB-27)**·**감사 로그(GPTWEB-31)**·**민감정보(GPTWEB-29)**·**표준 용어 사전·명명 규칙 검사(GPTWEB-28)**·**소스 근거 추출(GPTWEB-32)**·**AI 분류·태그 추천(GPTWEB-33, 연결별 옵트인·사용자 확정)**·**AI 비용 제어(GPTWEB-34, 캐시·예산·일시정지·사용량)** 사용 가능. PostgreSQL·MariaDB는 실서버 수용 테스트 통과, Oracle 미검증. 다음 후보: 15 IDE 연동, 감사 role 분리. (30 변경 알림은 사용자 결정으로 취소)

## 2. 저장소·브랜치
- **운영**: https://gptdba.devfor.link (내부망·Tailscale 전용, DNS A → 100.121.223.60). Portainer 스택 `gptdba`(id 58, git `main`, `compose.deploy.yaml`), Traefik(Let's Encrypt DNS-01)·crowdsec·ratelimit·Sablier(1시간 유휴 시 정지, 접속 시 깨어남). 앱 저장소 = stage PG `gptdba` 스키마. **배포 = main 최신 커밋에 태그 푸시**(Forgejo create 웹훅 → Portainer 스택 웹훅이 재빌드). 첫 관리자 `admin` 비밀번호는 로컬 `.env`의 `GPTDBA_PROD_ADMIN_PASSWORD`. 절차: `docs/runbooks/deploy.md`
- remote `origin` = `ssh://git@forgejo.dgst.me:2222/choihunchul/gptdba.git` (예전 GitHub는 remote `github`)
- `main` = PR #1~#29 (GPTWEB-8 = #16, 9 = #17, 10 = #18, 11 = #19, 37 = #20, 18/19 = #21, 22 = #22, 13 = #23~#27, 12 = #28, 23 = #29, 25 = #30, 앱 DB TLS = #32, 24 = #33, 26 = #34, 38 = #35, 27 = #36, 31 = #37, 29 = #38, 28 = 이번 PR). 태그 v0.1.0~v0.10.0
- 병합 끝난 작업 브랜치(로컬·원격에 남아 있음, 정리 가능): `feat/gptweb-*`, `fix/gptweb-35-*`, `docs/*`, `codex/table-metadata-jsonl-tags`

## 3. 구조
```
packages/core      domain·포트·에러·보안(scrypt, vault)·서비스·계약 테스트 키트(@gptdba/core/testing)
packages/adapters  Oracle / PostgreSQL / MariaDB 어댑터, capability matrix, DriverErrorRules
apps/server        Fastify API, 수집 실행기(jobs), Postgres 저장소(store/postgres), 마이그레이션, CLI
apps/web           React+Vite: 로그인·연결 목록·연결 개요(수집 상태)·스키마/객체 트리·객체 상세·탭·공유 URL (react-router, react-query)
src/ (루트)        동결된 VS Code 확장. 수정 금지
```

## 4. Plane 이슈 상태 (프로젝트 GPTDBA)
- **Done**: 1~29, 31~39 (39 새 연결 폼 저장 전 연결 테스트 `POST /api/v1/connections/test`, 관리자 전용·저장 안 함)
- **Cancelled**: 30 변경 알림
- **Backlog(다음 순서)**: 28·29·31, 32~34 AI 분류(의존성 출처를 근거로 사용), 14·15
- 후속(라벨 `MVP 이후`): 14, 15, 27~31. 추가 기능: 23~26. AI 분류: 32~34(사용자 추가)

## 5. 인프라·환경 (.env, git 미추적)
| 변수 | 용도 |
|---|---|
| `PGHOST`…`PGSSLMODE`, `DATABASE_URL` | 앱 저장소: stage PostgreSQL 18.6 (`stage.devfor.link/gptdba`), pg_trgm 1.6, **vector 0.8.7 설치됨** |
| `PLANE_PROJECT` | Plane 프로젝트 id |
| `GPTDBA_TEST_MARIADB_URL` | 수집 대상 테스트 MariaDB 11.4 (`TEST_GPTDBA` 등, 읽기 전용으로만 사용, DB 생성 권한 없음) |
| `GPTDBA_TEST_MARIADB_ADMIN_URL` | 쓰기 가능한 MariaDB 11.4.13 (stage). 계정 `gptdba_it`은 `gptdba_test_%` DB에만 ALL. 어댑터 통합 테스트(시퀀스·루틴·트리거·FK)와 GPTWEB-22 수용 테스트가 임시 DB를 만들고 지움 |
| `GPTDBA_TEST_ORACLE_URL` | (미설정) Oracle 서버가 생기면 수용 테스트 Oracle 흐름이 켜짐 |
| `GPTDBA_TEST_POSTGRE_URL` | 수집 대상 테스트 PostgreSQL 18.6 (`pos_scm`: 테이블 15·뷰 14·FK 4, **읽기 전용으로만 사용**) |
| (테스트 시) `GPTDBA_TEST_DATABASE_URL="$DATABASE_URL"` | Postgres 통합 테스트 활성화. 항상 임시 스키마 `gptdba_test_*` 사용 후 삭제 |
| `GPTDBA_MASTER_KEY`(base64 32B), `GPTDBA_MASTER_KEY_ID`(`k2026-10`) | 원본 DB 비밀번호 봉투 암호화 키. **.env에 생성해 둠(2026-10-22). 분실 시 저장된 원본 DB 비밀번호 복구 불가 → .env를 별도 안전한 곳에 백업** |
| `OPENAI_API_KEY` | 의미 검색 임베딩(OpenAI). 없으면 기능 꺼짐. 켜도 연결별 admin 승인 전엔 전송 안 함. 서버 전체 끄기 `GPTDBA_SEMANTIC_SEARCH=off` |
| `GPTDBA_ALLOWED_ORIGINS` | CSRF 허용 Origin. 현재 개발용 `http://localhost:5173,http://127.0.0.1:5173`. 운영 배포 시 실제 웹 주소로 교체(필수) |

- stage의 앱 스키마 `gptdba` = **운영 데이터**(테스트 금지). 코드는 스키마 v3(`0003_object_dependencies`)를 기대하고, 운영 컨테이너는 시작 시 마이그레이션(`GPTDBA_MIGRATE_ON_START=true`). 로컬 서버는 `npm run migrate -w @gptdba/server` 먼저
- stage 권장 조치: `REVOKE CREATE ON SCHEMA public FROM PUBLIC` (마이그레이션 경고 원인).
- pg_dump/pg_restore: `/opt/homebrew/opt/libpq/bin` (PATH에 없음).

## 6. 도구
- Plane CLI `~/.local/bin/plane` (링크 명령 없음 — 사용자가 CLI 수정 예정)
- Forgejo API 토큰 `~/.config/forgejo/token` (권한 repository rw). PR 생성·병합은 API, PR은 AGit(`git push origin <br>:refs/for/main`)도 가능
- codex CLI: `codex exec -s read-only "<리뷰 지시>"` (교차 리뷰). `--uncommitted`와 프롬프트 동시 사용 불가
- rtk가 `npx tsc` 출력을 바꿔서 오판한 적 있음 → `./node_modules/.bin/tsc`, `./node_modules/.bin/vitest` 직접 호출

## 7. 실행·검증 명령
```bash
./node_modules/.bin/vitest run && ./node_modules/.bin/tsc -p . --noEmit     # 동결 확장 (254 passed / 18 skipped)
set -a; . ./.env; set +a
GPTDBA_TEST_DATABASE_URL="$DATABASE_URL" npm run test:workspaces            # adapters 209, core 928, server 1743, web 513 (E2E 122)
npm run build:workspaces
npm run migrate -w @gptdba/server                                            # 배포 단계 마이그레이션
npm run user:create -w @gptdba/server -- --login admin --system-admin        # 첫 관리자만 CLI(비밀번호 stdin, 12자 이상). 이후 사용자는 웹 /admin/users
npm run import:legacy -w @gptdba/server -- --map map.json [--root .gptdba] [--dry-run]
npm run test:e2e                                                             # 브라우저 E2E (Chrome, 실제 서버·DB, 임시 스키마/DB 자동 정리). docs/e2e.md
npm run dev:server   # PORT 기본 8787 (로컬 8787은 다른 python 프로세스가 점유 중이었음)
npm run dev:web
npm run eval:semantic -w @gptdba/server                                      # 의미 검색 평가(OPENAI_API_KEY 필요, 임시 스키마 생성·삭제)
```

## 8. 작업 방식 (AGENTS.md 요약 + 실제 운영)
- TDD(실패 테스트 먼저). sub-agent가 테스트를 늦게 쓴 경우 **일부러 구현을 망가뜨려 테스트가 잡는지 확인**(mutation check) 후 승인
- 구현은 sonnet sub-agent, 메인은 검증·감독, **codex 교차 리뷰는 매 이슈 필수**, 지적 사항은 테스트 먼저로 수정
- 이슈 1개 = 브랜치 1개 = 커밋(들) → Forgejo PR → 병합. PR 본문 끝에 `Plane: [GPTWEB-N](https://plane.devfor.link/zodiac/browse/GPTWEB-N/)`
- Plane: 착수 시 In Progress, 커밋 후 코멘트(해시·요약) + Done
- 결정 문서: `docs/decisions/gptweb-<N>-*.md`

## 9. 보류·남은 할 일
1. **Plane↔Forgejo 상호 링크**: Plane 이슈 링크 추가는 CLI 수정 후. 대상: GPTWEB-17↔PR #8/#12/#13, 20↔#7, 21↔#9, 35↔#10, 36↔#11, 6↔#14, 7↔#15, 8↔#16, 9↔#17, 10↔#18, 11↔#19, 37↔#20, 18·19↔#21, 22↔#22 (1·2·3·5·16은 링크 완료). Forgejo PR 본문의 Plane 링크는 #2~#15 모두 있음
2. **AGENTS.md**에 "PR 만들면 Plane↔Forgejo 상호 링크" 절차 추가 (새 CLI 명령 기준)
3. **GPTWEB-16 수동 재현**: VS Code에서 S1~S9, 피드백 증상 확정
4. ~~MariaDB 실서버 미검증 항목~~ → `GPTDBA_TEST_MARIADB_ADMIN_URL`로 실행·통과(GPTWEB-22). 결과: `docs/acceptance/gptweb-22-results.md`
5. Oracle은 실서버 검증 전부 없음(가짜 드라이버만)

## 10. 알려진 한계·위험 (주요)
- Oracle은 실서버 검증 없음(수용 테스트·fixture는 준비됨, `GPTDBA_TEST_ORACLE_URL` 설정 시 실행). 결과·DB별 차이: `docs/acceptance/gptweb-22-results.md`
- stage MariaDB에 테스트 전용 계정 `gptdba_it`(2026-10-23 비밀번호 교체 — E2E 작업 중 콘솔 노출)(권한 `gptdba\_test\_%`만, URL은 .env `GPTDBA_TEST_MARIADB_ADMIN_URL`). 필요 없으면 `DROP USER 'gptdba_it'@'%'`
- 의미 검색: 유사도 하한 0.15는 객체 30개 평가로 정함(큰 스키마에서 정밀도 재측정 필요, 평가에 정밀도 지표 없음). 관계 라벨은 아직 임베딩 입력에 없음. 대기 인스턴스에서의 overlay 수정은 다음 워커 스윕(5분)에 반영. 질의 임베딩으로 검색당 약 +200ms
- overlay: 태그는 모두 사람이 확정한 태그(AI 추천은 GPTWEB-33 분류 화면에서 사람이 확정해야 태그가 됨). 관계 검증과 쓰기 사이에 수집 게시가 끼면 사라진 열을 가리키는 관계가 생길 수 있음(허용된 상태와 같음). overlay 삭제는 검색 재조정이 고치지 않음(다음 수집 때 반영). 레거시 가져오기에서 같은 열 쌍·다른 라벨 가상 FK는 이제 거절됨
- ERD: ELK는 메인 스레드(별도 청크 1.4MB, 필요할 때만 로드). 추론 FK(`inferred`)는 미구현. 다이어그램 이름 바꾸기 UI 없음. 비소유자 레이아웃은 세션 저장소에만(복제하면 편집). 관계 수가 수만이면 그래프 요청마다 전체 관계 읽기가 부담
- 검색: 문자열(exact/partial)만. 의미 검색은 GPTWEB-18/19. 열 overlay 설명은 색인 안 됨, overlay 편집은 다음 수집·스윕 때 반영(GPTWEB-11에서 훅). 색인 중엔 결과가 limit보다 적을 수 있음(`indexedCollectionId`로 표시)
- PostgreSQL DDL은 카탈로그로 재구성(테이블스페이스·소유자·권한·테이블 트리거 제외). Oracle DDL은 실서버 미검증
- 어댑터 통합 테스트는 DB 전체 스키마를 수집하므로, 동시에 다른 `gptdba_test_*` 스키마가 있으면 흔들릴 수 있음(테스트 병렬 실행 금지)
- 웹: 운영은 서버가 apps/web/dist를 같은 origin으로 서빙(SPA fallback 포함, GPTWEB-13). 개발은 Vite 프록시(`vite preview`+프록시는 E2E용). 웹 검증은 jsdom 단위 테스트 + Playwright E2E(`npm run test:e2e`, Chrome 필요, 단독 실행, Oracle·AI 분류는 범위 밖, `docs/e2e.md`)
- 의존성(GPTWEB-25): MariaDB는 의존성 카탈로그가 없어 뷰·루틴을 정의 텍스트로 추정(`parsed`, 화면 "추정"), 트리거만 catalog. 동적 SQL 누락, 같은 이름 오연결 가능. PostgreSQL identity 시퀀스·materialized view는 수집 대상이 아니라 간선도 없음. 스키마 diff는 의존성 변화를 비교하지 않음. 이전 수집에는 의존성 정보 없음(다시 수집하면 표시)
- 정의서 내보내기(GPTWEB-24): 권한은 연결 단위(객체 단위 권한 없음), 객체 2000·열 10만 상한(413), 동시 2건, 메모리에서 생성. Oracle 미검증
- 앱 DB 접속은 TLS(운영 verify-full + 고정 CA `GPTDBA_DATABASE_SSL_CA`, 로컬 verify-ca, `docs/runbooks/deploy.md`). 원본 테스트 DB dev.devfor.link는 서버 TLS 꺼짐
- 패스키(GPTWEB-38): 운영 `GPTDBA_REQUIRE_PASSKEY=true`. 패스키가 생긴 사용자는 비밀번호 로그인 거부(401 PASSKEY_REQUIRED). 첫 등록은 비밀번호를 믿는다(비밀번호를 아는 사람이 먼저 등록 가능). 분실 복구 = 관리자 "패스키 모두 삭제" 또는 CLI `npm run user:reset-passkeys -w @gptdba/server -- --login <id>`(`docs/runbooks/deploy.md`). 패스키 세션은 그 자격증명에 FK로 묶여 삭제 시 함께 끝남
- 환경 비교(GPTWEB-27): 같은 DB 종류끼리만, 스키마 이름 매핑만(객체 이름 매핑 없음), 기본으로 주석·열 순서 무시. PostgreSQL 어댑터 dataType에 정밀도가 없어 numeric(10,2)↔(12,2) 차이는 안 보임. API 토큰·MCP로는 접근 불가(후속)
- 민감정보(GPTWEB-29): 열 이름·주석만으로 탐지(행 데이터 미사용), 확정·오탐 제외는 결정 API로만(개인정보 체크박스도 이 API). 미리보기는 확정 열을 서버에서 가림(연결 admin만 원값), 뷰는 의존성을 따라 같은 이름 열을 가림 — 별칭으로 이름을 바꾼 뷰 열은 자동으로 못 잡음(뷰 열을 직접 확정)
- 용어 사전(GPTWEB-28): 팀 공용 1개(시스템 관리자 편집), CSV(UTF-8/CP949)·xlsx 가져오기는 미리 보기 후 전부 적용 또는 전부 거부. 명명 규칙 4종(미등록 단어·비표준 단어·도메인 불일치·미등록 용어), 예외는 연결 admin. PostgreSQL은 문자 길이는 비교되지만 numeric 정밀도는 수집 안 됨. 감사 행동 라벨은 core `AUDIT_ACTIONS` 타입으로 강제
- 소스 근거(GPTWEB-32): 요청 시 원본 DB에서 소스를 읽어 정제된 근거만 저장(원본 전문 저장 안 함). 정제는 패턴 기반이라 완전하지 않다(문자열 리터럴·비밀 대입·개인정보 패턴). 코드의 따옴표 없는 값은 식별자로 보고 남긴다(숫자는 가림). Oracle 패키지 루틴 분리는 휴리스틱이고 실서버 미검증
- AI 분류(GPTWEB-33): 서버 스위치+연결별 관리자 승인 시에만 OpenAI 호출. 3단계(전체 소스)는 정제된 근거만 보냄. 같은 입력은 재호출 안 함, 토큰 예산·속도 제한·일시정지·사용량 원장(GPTWEB-34). 예산 예약은 프로세스 단위(다중 인스턴스 원자 예약은 미구현). MCP는 확정 결과만 노출
- 수집기는 단일 active 인스턴스(advisory lease). 로그인 시도 제한은 프로세스 메모리 → 다중 인스턴스 시 공유 저장소 필요
- 행 미리보기(GPTWEB-14): `preview` 권한(connection admin은 항상) + 서버 스위치 `GPTDBA_PREVIEW_ENABLED`·행 상한 `GPTDBA_PREVIEW_MAX_ROWS`(기본 100), 감사에는 행 수만 기록(값 없음). 열 단위 권한·사용자별 속도 제한은 미구현, Oracle 실서버 미검증. `docs/decisions/gptweb-14-data-preview.md`
- 개인 API 토큰(GPTWEB-26): 읽기 전용(연결 read GET + /mcp), 미리보기·쓰기·관리 불가, SHA-256 해시만 저장, 최대 20개·1~365일. OAuth MCP 인가는 미구현. `/api`·`/mcp`는 Sablier blocking 라우터(`gptdba-api`, Traefik `sablier-gptdba-blocking@file`)
- 감사 로그(GPTWEB-31): 모든 API 라우트를 분류(새 라우트 미분류 시 테스트 실패), 값 미기록, 보존 `GPTDBA_AUDIT_RETENTION_DAYS`(기본 365). append-only는 트리거로 막지만 앱 role이 하나라 위조 가능(GUC·트리거 비활성) → 별도 감사 role 분리가 후속. OIDC 미구현
- 대용량 수집(컬럼 5만+)은 COPY 전환 필요, 메타데이터 크기 상한으로 실패 처리
- 제외 규칙: 반복 그룹 `(a|b)+` 금지(ReDoS 방지)
- 레거시 JSON 함수 키는 새 어댑터로 한 번 수집 후 재가져오기 필요
- 검색은 모든 백엔드에 1000건 요청(페이지 안정성) → pgvector 붙일 때 비용 확인
- 보존 30개 → 용량 추정 3배, 파티셔닝 검토 시점 앞당겨질 수 있음
