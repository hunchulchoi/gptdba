# GPTWEB-12 브라우저 E2E (실제 DB + 실제 브라우저)

로그인 → 수집(색인) → 검색 → 다중 ERD → 팀 설명 저장 흐름을 **실제 API 서버·빌드된 웹·실제 DB(PostgreSQL `pos_scm`, MariaDB fixture)** 로 Chrome에서 돌린다. 예전의 ad-hoc Playwright 점검을 커밋된 반복 가능한 스위트로 바꾼 것이다. HTTP 수준 수용 테스트(`docs/acceptance/gptweb-22-results.md`)와 겹치지 않게, 여기서는 **화면이 실제로 보여 주는 것**만 단언한다.

## 1. 실행

```bash
npm run test:e2e        # core·adapters·server·web 빌드 후 apps/e2e 실행 (환경은 .env에서 자동으로 채움)
```

- `test:workspaces`에는 포함되지 않는다(`apps/e2e`의 스크립트 이름이 `e2e`라 `npm test --workspaces`가 건너뜀).
- 빌드를 건너뛰고 스펙 하나만: `cd apps/e2e && ../../node_modules/.bin/playwright test specs/05` (단, 서버·웹을 고쳤다면 먼저 `npm run build -w @gptdba/server -w @gptdba/web`. 스위트는 `dist/`를 그대로 실행한다).
- 소요: 테스트 약 3분 15초(스펙 19개, 테스트 122개) + 빌드 약 20초. 설정(스키마·서버·fixture·첫 수집)은 약 10초.

### 필요한 환경 변수 (`.env`에 있으면 자동 사용, 이미 설정된 값은 덮어쓰지 않음)

| 변수 | 용도 |
|---|---|
| `DATABASE_URL` | 앱 저장소(stage PostgreSQL). 실행마다 임시 스키마 `gptdba_test_e2e_<hex>`를 만들고 끝나면 삭제 |
| `GPTDBA_TEST_MARIADB_ADMIN_URL` | 쓰기 가능한 stage MariaDB. 임시 DB `gptdba_test_e2e_<hex>`(+`_b`)에 GPTWEB-22 fixture(`packages/adapters/test/fixtures/acceptance/mariadb.sql`) + 고립 그룹용 표 2개를 만들고 끝나면 삭제 |
| `GPTDBA_TEST_POSTGRE_URL` | `pos_scm` (읽기 전용으로만 사용) |
| `E2E_API_PORT` (18787), `E2E_WEB_PORT` (14173) | 포트(`.env`에 둬도 됨 — config가 가장 먼저 `.env`를 읽음). 웹 출처는 `http://localhost:<web port>`(서버 CSRF 허용 목록과 문자 그대로 비교되므로 `127.0.0.1`이 아님) |
| `E2E_BROWSER_CHANNEL` | 기본 `chrome`(설치된 Chrome, 브라우저 다운로드 없음). `msedge`, 또는 `chromium`(Playwright가 받은 Chromium) |
| `E2E_MASTER_KEY` | 선택. 없으면 실행마다 임의 키(연결 비밀번호 봉투 암호화) |

`.env`는 `set -a; . ./.env`와 같은 방식(셸이 source)으로 읽는다(값 안의 따옴표가 셸 규칙대로 해석됨).
`OPENAI_API_KEY`는 서버에 **전달하지 않는다** — 의미 검색은 가짜 제공자로만 돈다.

### 설정·정리 (`apps/e2e/global-setup.ts`, `global-teardown.ts`)

1. 임시 앱 스키마 → `migrateCli`(마이그레이션) → `userCreateCli`로 사용자 4명(`e2e_admin`=시스템 관리자, `e2e_reader`, `e2e_editor`, `e2e_stranger`=권한 없음, 임의 비밀번호).
2. MariaDB fixture 생성 → API 서버(`node dist/main.js`, `GPTDBA_SCHEMA`, `GPTDBA_COOKIE_SECURE=false`, `GPTDBA_ALLOWED_ORIGINS`, 가짜 임베딩·가짜 AI 분류 제공자) → 웹(`vite preview`, `/api`는 `apps/web/vite.config.ts`의 프록시로 서버에 전달; 목적지는 `GPTDBA_API_TARGET`).
3. 사용자별 세션(storage state)을 API 로그인으로 저장, 연결 2개 등록(`pos_scm`=PostgreSQL, `e2e_maria`=MariaDB fixture), reader=조회·editor=편집 권한 부여, MariaDB에는 fixture 스키마만 남기는 제외 규칙(수집기는 계정이 보는 모든 DB를 읽으므로 필수), 첫 수집.
4. 정리: 기록한 PID(+시작 시각+명령줄이 `ps`와 일치할 때만; 낡은 상태 파일이 무관한 프로세스를 죽이지 않도록)로만 서버를 종료(SIGTERM → 12초 뒤 SIGKILL), 스키마·DB 삭제(57014는 1회 재시도). 상태는 `apps/e2e/.run/state.json`에 설정 도중에도 저장되어, 설정이 중간에 실패하거나 프로세스가 죽어도 다음 실행의 시작 시 같은 정리 루틴이 먼저 돈다. 삭제는 이름이 `^gptdba_test_e2e_[0-9a-f]+$`인 것만(다른 `gptdba_test_*`는 건드리지 않음).
5. **비밀 보호**: trace·video는 끈다(요청 본문·입력값이 남음). 비밀번호는 `fillSecret()`(DOM으로 값 설정)로만 입력해 Playwright 호출 로그·HTML 보고서에 값이 찍히지 않는다. `npm run e2e` 끝에 `scripts/check-secrets.mjs`가 `.env`의 DB 비밀번호와 실행별 사용자 비밀번호를 `test-results/`·`playwright-report/`·`.run/`에서 찾아 있으면 실패시킨다(`npm run check:secrets -w @gptdba/e2e`로 단독 실행). 실패 시 스크린샷은 `apps/e2e/test-results/`, HTML 보고서는 `apps/e2e/playwright-report/`(둘 다 git 제외). 서버·웹 로그는 `apps/e2e/.run/{api,web}.log`.

### 가짜 임베딩 제공자 (테스트 전용 훅)

`GPTDBA_EMBEDDING_PROVIDER=fake` — 단어 주머니 방식의 결정적 제공자(`apps/server/src/embedding/fakeEmbeddingProvider.ts`, 네트워크 없음). `NODE_ENV=production`이면 서버 시작을 거부한다. 관련 변수: `GPTDBA_EMBEDDING_DIMENSION`(기본 256, E2E는 1024), `GPTDBA_FAKE_EMBEDDING_CONCEPTS`(JSON `{"구매자":"customers"}` — 같은 축으로 묶을 동의어). 이 값이 있으면 `OPENAI_API_KEY` 없이도 의미 검색이 "사용 가능"으로 보이며, 연결별 admin 승인(옵트인) 규칙은 그대로다.

### 가짜 AI 분류 제공자 (테스트 전용 훅)

`GPTDBA_CLASSIFICATION_PROVIDER=fake` — 이름·주석의 키워드(order/주문, member·user·customer/회원, pay·settle·sales/정산)로 업무·역할을 정하는 결정적 제공자(`apps/server/src/classification/fakeClassificationProvider.ts`, 네트워크 없음, `NODE_ENV=production`이면 거부). `OPENAI_API_KEY` 없이도 분류가 "사용 가능"으로 보이며 연결별 admin 승인(옵트인)·단계 규칙은 그대로다. E2E 서버는 `GPTDBA_CLASSIFICATION_SWEEP_MS=3000`으로 워커 스윕을 짧게 한다. `pos_scm`에서 키워드에 걸리는 객체가 적어(표 2개 + 뷰) 스펙은 목록 API에서 추천 상태·업무가 있는 객체 3개를 골라 쓴다.

## 2. 스펙과 단언

| 파일 | 단언하는 것 |
|---|---|
| `01-auth-permissions` | 미로그인 딥링크 → `/login?next=` → 로그인 후 복귀 · 틀린 비밀번호 고정 문구 · `next=//evil` 은 `/` 로 · 로그아웃 후 보호 URL은 다시 로그인 · reader: 수집/편집/설정/관리 UI 없음, `/admin/*`·설정은 "권한이 부족합니다", API 쓰기는 403이고 아무것도 쓰이지 않음 · editor: 설정 탭은 "제외 규칙"만 · stranger: 연결 0개, 남의 연결·객체·존재하지 않는 id 모두 같은 "찾을 수 없거나 접근 권한이 없습니다"(응답 본문까지 동일) |
| `02-indexing` | UI로 연결 생성(비밀번호 비노출) · 연결 테스트 · 수집 전 상태 · UI 수집: 완료 건수가 API와 일치, 헤더 배지, 트리(수집 단계 순서는 실제 DB 수집이 1~3초라 관측이 운 문제여서 E2E에서 단언하지 않고 서버 `collectionRunner` 테스트가 담당) · **실패 복구**: 설정에서 비밀번호를 망가뜨리면 수집이 `AUTHENTICATION_FAILED` 고정 문구로 실패(비밀번호·드라이버 문구 비노출)하고 이전 게시본(객체 id 목록 동일, 트리·상세)이 그대로 열림 → 비밀번호 복구 후 수집 성공 |
| `03-search` | 정확 일치가 맨 앞+"정확 일치" · 대소문자만 다른 객체 구분 · 부분 일치·종류 칩·URL(`kind=`) 새로고침·뒤로가기 · 헤더 검색창과 `/` 단축키 · 2자 미만/결과 없음 문구 · **연결 격리**(양방향, UI·API) · 권한 없는 연결 검색은 404(`semantic` 값과 무관) · **의미 검색(가짜 제공자)**: 기본 꺼짐(스위치 숨김, admin에게 켜기 링크) → admin이 전송 내용·모델 확인 후 켜기 → 벡터 100% → 의미만 맞는 질의("구매자")가 `customers`를 "관련 항목"으로 찾음, 식별자 검색은 정확 일치 우선 유지, 스위치 on/off와 `semantic=0/1` URL·새로고침, 다른 연결·권한 격리, 끄면 벡터 삭제·문자열 검색 유지 |
| `04-detail-ddl` | 종류별 탭(표 7, 뷰 5, 루틴·트리거·시퀀스 4; 마지막이 "의존성")과 실제 DDL · 열·PK·FK(나가는/들어오는)·인덱스 · MariaDB 트리거에 대상 테이블 없음(capability 차이) · `?tab=` 새로고침·뒤로/앞으로·알 수 없는/없는 종류의 탭은 개요로 · 열린 화면 탭이 새로고침 후 유지되고 마지막 `?tab=` 기억, 탭 닫기 · 없는 객체 문구 · PostgreSQL `pos_scm` 표·뷰 DDL |
| `05-multi-erd` | 객체 페이지에서 around-ERD, 노드 선택·드래그 · "다이어그램으로 저장" → 두 번째 탭(상태 독립) · 스키마 화면 다중 선택(FK 없는 표 포함) → 세 번째 탭, **선택한 표 4개가 모두 그려짐**(비연결 표시를 꺼도) · **세 탭을 번갈아 전환**해도 각자 노드·위치·선택 유지, 겹침 없음, 서로 누출 없음 · 새로고침 유지 · 서버에 저장된 드래그 위치를 새 브라우저 세션이 봄 · 비소유자에겐 비공개 다이어그램 안 보임 · 깊이 0→1→2: 이웃 추가, 기존 위치 유지, 겹침 없음, URL·뒤로가기 · 방향 제한 · **동시 편집**: 오래된 탭은 충돌 문구, 아무것도 덮어쓰지 않음, 다시 불러오면 추가 가능 · 목록: 복제·취소 가능한 삭제 확인 |
| `06-connection-isolation` | 연결 전환 시 트리·객체·ERD·다이어그램이 상대 연결 것을 보이지 않음(다른 연결 URL에서 객체·다이어그램 id 불명, API 404), 연결별 다이어그램 목록, 뒤로/앞으로, 탭 링크가 각자 연결로 |
| `07-overlay` | 팀 설명·메모·사용 상태·태그 저장(수집 주석과 분리 표시) · 검색 가능(설명 단어·태그), 태그 페이지/개수 · 열 overlay·이력 탭 · 가상 FK 생성 → ERD 점선 간선 + 범례 토글 · **원본 변경 후 재수집**(새 열 반영)에서도 overlay·열 overlay·가상 FK·검색 유지 · **동시 편집 충돌**: 충돌 패널(내 입력/현재 값), "현재 값 불러오기"와 "내 값으로 다시 저장" · 가상 FK 수정·삭제와 간선 제거 · overlay 삭제 → 검색에서 즉시 사라지고 수집 데이터는 그대로 |
| `08-admin` | 사용자 생성(짧은 비밀번호·중복 아이디 거절) → 권한 부여 → 그 사용자는 부여된 연결만 보고 나머지는 "찾을 수 없음", 단계별 UI(조회 → 편집 → 회수) · 두 관리자의 권한 목록 동시 편집(낡은 목록 경고, 아무것도 쓰이지 않음) · 자기 보호 · 비밀번호 재설정은 기존 세션을 끊음 · 본인 비밀번호 변경 · 비활성화는 세션·다음 로그인 차단 |
| `09-changes` | (GPTWEB-23) MariaDB fixture에 실제 DDL(열 추가·타입 변경) → UI에서 재수집 → 개요 "지난 수집 이후 변경" 카드(추가 0 · 삭제 0 · 변경 2) → 변경 화면(목록·탭 "변경: 연결명") → 객체 상세(추가 열, 타입 이전 → 이후) → 필터 URL·뒤로 가기 → 객체 "변경" 탭 |
| `10-dependencies` | (GPTWEB-25) MariaDB fixture에 뷰의 뷰를 추가하고 UI로 재수집 → 표 객체 페이지 "의존성" 탭 "이 객체를 사용하는 객체"에 뷰가 "추정" 배지와 함께(MariaDB는 정의 파싱) · 깊이 2에서 뷰의 뷰가 "경유 customer_orders"로 · 뷰 링크 → 뷰의 "이 객체가 사용하는 객체"에 표(들) · 표+뷰 다이어그램에서 "의존성" 토글을 켜면 의존성 간선(`.erd-edge-dependency`) 1개 · PostgreSQL `pos_scm`: 표를 쓰는 뷰가 "추정" 없이(catalog) 나오고 뷰에서 표로 되돌아감 |
| `11-export` | (GPTWEB-24) 연결 개요 "정의서 내보내기" 대화상자에서 Excel → 다운로드 파일명이 `.xlsx`로 끝나고 연결 이름 포함 · exceljs로 파싱: "목록" 시트, `customers` 시트에 열 이름(id·name·email)과 한글 DB 주석("고객 이름") 보존 · 객체 페이지 "정의서" 메뉴 → Markdown 다운로드(`.md`, 표 제목·열 행·한글 주석) · 화면에서 저장한 팀 설명이 Markdown과 연결 전체 Excel 양쪽에 나타남 (exceljs는 서버 워크스페이스의 4.4.0을 루트 node_modules에서 가져옴) |
| `12-mcp` | (GPTWEB-26) 계정 화면에서 토큰 `e2e-mcp`(90일) 생성 → 한 번만 보이는 대화상자에서 원문(`gptdba_pat_…`) 읽기 → 닫으면 페이지 HTML·저장소·URL·새로고침 후에도 원문 없음, 목록에 "사용 중"·"사용 안 함" · MCP SDK 클라이언트(`StreamableHTTPClientTransport`, 서버 `/mcp`, Bearer 헤더)로 도구 9개 확인, `list_connections`에 editor가 읽을 수 있는 fixture 연결, `search_objects`로 `customers` 검색, `get_object` 열(id·name·email), 모든 결과에 fixture 연결 비밀번호 없음 · REST Bearer: 읽기 라우트 200, `/preview` 403 `TOKEN_SCOPE`, POST 403 `TOKEN_SCOPE` · UI에서 폐기 → 다음 MCP 호출·REST 401 (`@modelcontextprotocol/sdk`는 서버 워크스페이스 의존성을 루트 node_modules에서 가져옴; API 서버 주소로 직접 호출) |
| `13-passkey` | (GPTWEB-38) **별도 스택**(아래 §4)에서 `GPTDBA_REQUIRE_PASSKEY=true`. CDP 가상 인증기(`WebAuthn.addVirtualAuthenticator`, ctap2·internal·resident key·UV) · 비밀번호 로그인 → 모든 경로(`/account`, `/search`, `/admin/users`, 없는 연결)가 "패스키 등록" 화면, API는 403 `PASSKEY_ENROLLMENT_REQUIRED`(`GET /connections`, 토큰 발급 포함), `/auth/me`는 연결 0개 · 등록 → 원래 URL로 앱 사용 가능, 토큰 발급 201 · 로그아웃 후 비밀번호 로그인은 "이 계정은 패스키로만 로그인할 수 있습니다."로 거절, "패스키로 로그인"은 성공 · 계정 화면: 패스키 1개, 마지막이라 삭제 버튼 비활성 → 두 번째(usb 인증기) 추가, 이름 변경, 하나 삭제 · 다른 관리자가 사용자 화면에서 "패스키 모두 삭제" → 사용자 세션 종료(401, 새로고침 시 로그인 화면) → 비밀번호 로그인은 다시 등록 화면 |
| `14-compare` | (GPTWEB-27) 스펙이 `beforeAll`에서 두 번째 MariaDB 데이터베이스 `gptdba_test_e2e_<hex>_prod`를 만든다(GPTWEB-22 fixture 전체 + `warehouses`·`stock_levels`의 복사본에 의도적 차이 5개: 표 `shipments` 추가, `Order Notes` 삭제, `OrderItems.ProductName` 열 삭제, `categories.name` `varchar(100)`→`varchar(200)`, `audit_log`에 인덱스 추가; 앞선 스펙이 기준에 남긴 열(07의 `vip_flag`)은 복사본에도 더해 차이가 의도한 5개만 남게 함). 연결 `e2e_maria_prod`로 등록(관리자만 읽음, 제외 규칙으로 자기 DB만), 기준·대상 모두 새로 수집 · "환경 비교" → "비교 만들기": 기준 `e2e_maria` → 대상 `e2e_maria_prod`, 스키마 매핑 기준 DB → 대상 DB, 저장 · 결과 화면: 요약 "대상에만 1 · 기준에만 1 · 다름 3 · 같음 N", 객체 5개와 배지, 스키마 라벨 `기준 → 대상`, 필터 URL(`change=added`)·뒤로 · 객체 상세: 타입 변경 행(`varchar(100)` → `varchar(200)`), 삭제된 열 행("기준에만"), 인덱스 이름 · Excel/Markdown 내보내기 파일을 exceljs·텍스트로 확인(요약 문장, 객체 이름, 열·인덱스 이름, "대상에만"/"기준에만") · 둘째 연결 읽기 권한이 없는 editor: 목록에 없음, 상세·결과 API 404이고 메시지가 없는 id와 같음, 화면은 "비교를 찾을 수 없거나…" · 이름 변경 후 목록·결과에 반영, 삭제 확인 대화상자 → 목록 비어 있음, API 404 |
| `15-audit` | (GPTWEB-31) editor가 브라우저에서 객체 상세 → DDL 탭 → 고유 검색어(`zqxaudit-needle-7731`)로 검색 → 팀 설명(고유 문구) 저장, 그리고 관리자 API(`/admin/audit`, `/export`)가 403 · 관리자가 관리 → "감사 로그"에서 사용자=editor 필터: 객체 조회·DDL 조회·검색·객체 설명 수정 행이 "성공" 배지, 감사 로그 조회 행은 "거부" 배지, 관리자 본인 행은 없음 · 행 펼침: 경로가 `/api/v1/connections/:cid/objects/:oid`(실제 id 없음), 검색 행의 세부 정보는 `queryLength`만, 표에 검색어·설명 문구가 없음 · 분류=변경 필터(조회·검색 행 사라짐), 시작일·종료일(오늘~내일은 행 있음, 2000년 1월은 "조건에 맞는 기록이 없습니다") · CSV 내보내기: `audit-YYYY-MM-DD.csv`, 헤더(`actor_login`, `action`), editor login과 `object.view` 포함, 검색어·팀 설명·수집 주석 값은 없음 ("더 보기"는 기본 페이지 크기보다 행이 적어 다루지 않음) |
| `16-sensitive` | (GPTWEB-29) 스펙 시작·끝에 customers 열의 민감정보 결정을 모두 해제하므로 순서와 무관하다(앞선 07의 "개인정보" 체크도 확정 결정을 만든다 — 07은 배지 `민감정보: …`로 단언). editor가 연결 화면 "민감정보" 메뉴 → 후보 탭(기본)에 `customers.email`이 분류 "이메일"·근거 "이름: email"로, `name`(DB 주석 "고객 이름")이 후보로 나옴 → `email` 선택 후 "확정", `name` 선택 후 "오탐 제외"(각각 "1건 처리했습니다") → 확정 탭에는 email(이메일)만, 제외됨 탭에는 name만, 새로고침 후 후보 탭에는 둘 다 없음 · 객체 "열" 탭: email 행에 배지 "민감정보: 이메일", name 행에는 확정·후보 배지 없음 · 객체 "정의서" → Markdown: 열 표에 "민감정보" 열, email 칸 "이메일", 제외한 name 칸은 빔 · 미리보기: 스펙이 admin API로 reader에게 `canPreview`를 더하고(기존 권한 목록을 저장했다가 `afterAll`에서 복원) reader가 `?tab=preview`를 열면 `/preview` 응답 본문과 페이지 HTML 어디에도 원래 값(`a@example.com`)이 없고, email 열 머리글·셀 2개가 `masked` 클래스·`••••`·툴팁 "민감정보(관리자만 볼 수 있음)"이며 다른 열(`alpha`)은 보임 · 시스템 관리자(연결 admin 수준)는 같은 미리보기에서 원래 값을 보고 `masked` 셀이 없음 · 관리자 감사 로그: editor 필터에 `sensitive.decide` 행(성공; 아직 한글 라벨이 없어 액션 키 그대로 표시), reader 필터의 "행 데이터 미리보기" 행 상세 `masked` = 1, 표에 원래 값·`••••` 없음 · 마지막에 확정·제외됨 탭에서 "해제"하면 두 탭에 customers 열이 없고 후보 API에 email·name이 다시 나옴 |
| `17-glossary` | (GPTWEB-28) 스펙 시작·끝에 사전 전체와 명명 예외를 API로 지우므로 순서와 무관하다. 관리자가 "용어 사전"에서 템플릿을 받아 exceljs로 열면 시트 `단어`·`도메인`·`용어` · 스펙이 exceljs로 만든 xlsx(단어 6·도메인 2·용어 2)를 가져오기 대화상자에 올리면 적용은 비활성 → "미리 보기"가 추가 6·2·2, 수정·삭제 0을 보이고 서버에는 아무것도 쓰지 않음(dry run) → "적용" 후 세 탭의 목록·건수·필터 · 단어 `수량`의 설명 수정(버전 2) · 연결 "명명 규칙": 요약(검사 열·오류·경고·예외 0)과 열별 규칙 — `Orders.CustomerId`=비표준 단어(동의어 CUSTOMER → 제안 CUST), `OrderItems.ProductName`=미등록 단어(PRODUCT), `Orders.status` varchar(20)=도메인 불일치(제안 `상태V10 = varchar(10)`), `OrderItems.qty`=미등록 용어, 준수 열 `order_no`(Orders·OrderItems)는 어느 상태에도 없음 · 규칙 필터 URL · 예외 승인(사유 없으면 승인 버튼 비활성) → 미해결에서 사라지고 요약 예외 1·오류 −1 → "예외 처리됨" 상태에 사유와 함께 → 해제하면 미해결로 복귀 · editor(시스템 관리자 아님): 사전 표는 보이고 추가·가져오기·수정·삭제 버튼 없음, `POST /glossary/words` 403, 명명 화면에 예외 버튼·체크박스 없음, 예외 승인 API 403 · 한글 용어 `주문번호` 검색 → "용어 '주문번호' → ORDER_NO 로도 찾았습니다" 안내와 `Orders`·`OrderItems` 결과, `term-columns` API가 `order_no`를 돌려줌 · 감사 로그(관리자 필터): "용어 사전 가져오기"·"표준 단어 수정"·"명명 규칙 예외 승인"·"명명 규칙 예외 해제" 행이 "성공"이고 사유·설명 문구는 표에 없음(행동 라벨은 core `AUDIT_ACTIONS` 타입으로 빠짐없이 강제) · 마지막에 사전을 비우면 명명 화면이 다시 "용어 사전을 먼저 등록하세요" |
| `18-evidence` | (GPTWEB-32) PostgreSQL `pos_scm`에서 표를 쓰는 뷰의 "의존성" 탭 → "소스 근거" 구역이 "소스 근거를 아직 만들지 않았습니다"(실행마다 새 앱 스키마) → "근거 추출" → 상태 "완료", 버튼이 "다시 추출"로, 참조 객체 링크와 SELECT 문장 조각 표시, 링크를 누르면 그 표로 이동 · 표에서 "근거 추출" → "소스 없음" · reader(읽기 전용)가 같은 뷰의 의존성 탭에서 추출된 근거(완료·참조 링크·문장 조각)를 봄. 서버 `dist/`가 최신이어야 한다(옛 빌드면 구역에 추출 버튼이 없음) |
| `19-classification` | (GPTWEB-33) PostgreSQL `pos_scm`, 가짜 분류 제공자(아래). admin이 연결 설정 "AI 분류" 탭에서 1단계로 켜기 → 확인 대화상자에 보내는 것(열 이름·타입·주석 등)·보내지 않는 것(행 데이터)·목적지 `classification.fake`·모델 `fake-classifier`가 나오고(1단계라 소스 근거 문구 없음) 확인 후 "켜짐"·승인자 표시 · 워커가 분류하면(켜기 직후 `expect.poll`로 API 목록 대기) "AI 분류" 목록에 업무·"추천" 상태 행, 상태 필터 URL · 객체 개요 "AI 추천" 카드: 먼저 수동 태그를 달고 "수락" → 태그에 `업무:<업무>`·`역할:…`가 더해지고 수동 태그도 그대로(새로고침 후에도) · 다른 객체 "수정 후 수락"(태그를 `e2e수정태그`로 편집)은 편집한 태그가 들어가고, 세 번째 객체 "거절"은 `업무:`/`역할:` 태그가 하나도 없고 새로고침 후에도 "거절" 표시 · reader는 카드(확정 표시)를 보지만 버튼 0개 · (GPTWEB-34) 설정 탭의 "AI 사용량" 영역에 실제·예상 입력 토큰, 캐시 적중률, 단가 미설정 안내가 보이고 "일시 중지" → "일시 중지됨" 표시와 "다시 시작" 버튼(새로고침 후에도 유지) → 다시 시작하면 원래대로 · 끄기(확인 대화상자) → 카드에 "꺼짐" 배지·버튼 없음, 이미 수락한 태그는 유지 |

서버 쪽(vitest, `apps/server/test`)에서 이번에 보강한 것: 가짜 제공자 훅(`fakeEmbeddingHook`), 임베딩 워커의 **모델·차원 일관성**(제공자가 선언한 차원과 다른 길이/개수의 벡터를 돌려주면 저장하지 않고 `DIMENSION_MISMATCH`로 종결 — 아래 §3), 마이그레이션 **실패 후 복구**(`migrate.test.ts`). 이미 있던 것: 마이그레이션 중간 실패 롤백(`migrate.test.ts`), 변경된 문서의 낡은 벡터 제외·삭제된 문서 제외(`vectorSearchBackendContract`), overlay 편집 시 해당 객체만 재임베딩(`embeddingWorker`, `semanticHttp`), DB 수준 차원 CHECK(`postgresStore`), 임베딩 장애 시 문자열 검색 대체(`semanticHttp`), 권한 필터 누출(`crossDb.acceptance`, `semanticHttp`).

## 3. E2E가 찾아낸 제품 문제 (수정 완료)

1. **ERD 탭 전환 때 건드리지 않은 노드가 다른 곳으로 이동** (`apps/web/src/pages/erd/ErdWorkspace.tsx`): 드래그한 노드의 위치만 세션에 저장되어, 탭을 떠났다 돌아오면 나머지 노드가 자동 배치로 다시 계산되어 위치가 바뀌었다(수백 px). 자동 배치 위치도 세션에 저장하도록 수정(드래그 위치가 우선). 회귀 테스트: `apps/web/test/erd.test.tsx` "keeps auto-placed positions…".
2. **임베딩 차원/개수 불일치 시 문서가 영구 대기** (`apps/server/src/embedding/embeddingWorker.ts`): 제공자가 선언 차원과 다른 벡터를 돌려주면 테이블 CHECK가 저장을 거부하는데 워커가 이를 실패로 기록하지 않아, 문서가 `pending`으로 남고 매 스윕마다 제공자로 다시 전송됐다(비용·반복). 이제 `DIMENSION_MISMATCH`로 종결 실패 처리(내용 변경·admin 재시도 전까지 재전송 없음). 테스트: `embeddingWorker.test.ts` "model and dimension consistency".

## 3-0. 비교 대상 DB (14-compare)

- 임시 MariaDB DB `gptdba_test_e2e_<hex>_prod`(새 hex)는 스펙이 만들고 `afterAll`에서 지운다. 만들기 **전에** `.run/state.json`의 `compare.database`에 기록하므로, 스펙이 도중에 죽어도 다음 실행 시작 또는 전역 teardown의 `cleanupFromState`(→ `cleanupCompareDatabase`)가 지운다. 삭제는 `^gptdba_test_e2e_[0-9a-f]+_prod$`만(fixture SQL이 함께 만드는 `<db>_prod_b`도 만든 직후 지우고, 정리 때도 한 번 더 `IF EXISTS`로 지운다).
- 기준 연결(`e2e_maria`)의 제외 규칙은 "이름이 fixture와 어느 한 글자라도 다른 DB"만 제외하므로, 새 hex를 쓴 `_prod` DB는 기준 수집에 들어오지 않는다. `e2e_maria_prod`에는 같은 방식으로 자기 DB만 남기는 규칙을 건다.
- 기준은 비교 직전에 다시 수집한다(앞선 스펙의 DDL이 게시본에 반영돼 있거나 되돌려졌을 수 있으므로).

## 3-1. 패스키 스택 (13-passkey)

기본 스택(다른 모든 스펙)은 `GPTDBA_REQUIRE_PASSKEY`를 끈 채로 둔다. 13번 스펙만 `beforeAll`에서 **두 번째 API + 웹 스택**을 띄운다(`support/passkeyStack.ts`).

- 포트는 기본 스택 +1(`E2E_API_PORT+1`, `E2E_WEB_PORT+1`), 허용 origin은 그 웹의 `http://localhost:<port>`, RP ID `localhost`, `GPTDBA_REQUIRE_PASSKEY=true`.
- 자기 임시 앱 스키마 `gptdba_test_e2e_<hex>`(같은 이름 규칙이라 기존 삭제 보호 정규식이 적용됨)와 사용자 2명(`pk_admin`=시스템 관리자, `pk_member`). 연결·fixture·수집은 없다(패스키 흐름에 불필요).
- 정리: `afterAll`이 PID(시작 시각·명령줄 일치 시에만)로 두 프로세스를 끄고 스키마를 삭제한다. 시작 직후 `.run/state.json`의 `passkey` 항목에 스키마·PID를 기록하므로, 스펙이 도중에 죽어도 다음 실행(또는 전역 teardown)의 `cleanupFromState`가 같은 정리를 한다. 로그는 `.run/{api,web}-passkey.log`. 이 사용자들의 비밀번호도 `secrets.json`에 더해 `check:secrets`가 찾는다.
- 브라우저: 스펙이 자기 컨텍스트 2개(사용자·관리자)를 만들고 각자 CDP 세션으로 가상 인증기를 붙인다. Chrome은 internal 인증기를 환경당 1개만 허용하므로 두 번째 패스키 추가에는 `usb` 인증기를 쓴다. 가상 인증기의 자동 presence가 켜져 있으면 로그인 화면의 conditional UI(autofill) 요청이 페이지 로드만으로 스스로 로그인해 버리므로, "비밀번호는 거절" 단계에서는 `WebAuthn.setAutomaticPresenceSimulation`을 잠시 끈다.

## 4. 범위 밖 · 한계 · 플레이키 메모

- **Oracle**: 실서버가 없어 E2E에 포함하지 않았다(수용 테스트와 같은 이유, `docs/acceptance/gptweb-22-results.md`).
- **AI 분류**: 실제 OpenAI 제공자는 E2E에서 돌리지 않는다(가짜 제공자만). 토큰 예산·비용 집계(GPTWEB-34)는 범위 밖.
- 실제 OpenAI 키를 쓰는 의미 검색 평가는 이 스위트에서 돌리지 않는다. 관련도·재현율·지연 평가는 `npm run eval:semantic -w @gptdba/server`(키 필요, 임시 스키마 생성·삭제), 질의 세트 `docs/eval/semantic-queries.json`, 결과는 `docs/decisions/gptweb-18-19-semantic-search.md` §6. E2E는 가짜 제공자로 흐름(옵트인 → 임베딩 → 하이브리드 검색 → 끄기)과 격리만 검증한다. 가짜 제공자는 실패를 만들 수 없어, 임베딩 장애 시 문자열 검색 대체는 서버 테스트(`semanticHttp`)가 담당한다.
- 모바일/좁은 화면·접근성 도구·다국어·다크 모드는 다루지 않는다. Chrome(데스크톱 1440×900)만.
- 스키마는 같은 stage 서버를 쓰는 다른 `gptdba_test_*` 작업(어댑터 통합·수용 테스트)과 **동시에 돌리지 않는다**. MariaDB 계정은 `gptdba_test_%` 모든 DB를 보므로 제외 규칙으로 fixture만 남기지만, 다른 스위트의 DB가 생기고 사라지는 동안 수집이 흔들릴 수 있다(어댑터 통합 테스트와 같은 제약).
- 컨트롤드 체크박스/스위치(비연결 표시, 의미 검색 포함 등)는 Playwright의 `check()`/`uncheck()`가 "상태 안 바뀜"으로 실패한다(상태가 URL·서버 왕복 후에 바뀜). 스펙은 `click()` + 결과 단언을 쓴다. 비어 있지 않은 `<textarea>`가 든 `<label>`은 접근 가능한 이름에 값이 붙으므로(`메모 A의 메모`) 정확 일치 라벨 선택자를 쓰지 않는다.
- 동시 편집·ERD 스펙은 두 브라우저 컨텍스트를 한 테스트 안에서 직렬로 조작한다(경쟁 조건을 만들지 않고 "다른 쪽이 먼저 저장"을 결정적으로 재현).
