# GPTWEB-31 감사 로그

- 상태: core·server 구현 완료, 웹 화면 진행 중 (브랜치 `feat/gptweb-31-audit-log`)
- 기록 대상: 연결·객체 조회, overlay 수정, 권한·연결 설정 변경, DDL·행 데이터 조회. 사용자, 시각, 대상을 함께 남긴다.
- 사용자: 관리자가 검색한다.
- 완료 기준
  - 고칠 수 없게(append-only) 저장한다.
  - 보존 기간을 설정할 수 있다.
  - 비밀번호와 행 데이터 값은 기록하지 않는다.
- 연계: GPTWEB-26(API 토큰·MCP), GPTWEB-38(패스키). 인증 수단을 함께 남긴다.

## 1. 무엇을 기록하나 — 라우트 분류표 한 곳 (fail closed)

- `apps/server/src/http/auditRules.ts`의 표가 라우트 템플릿과 메서드마다 `{ action, category, target? }`을 정하거나, 기록하지 않음(`skip`)을 명시한다.
- **등록된 모든 `/api` 라우트는 이 표에 있어야 한다.** 테스트가 `app.apiRoutes`를 모두 열거해서 확인하므로, 새 라우트를 분류하지 않으면 테스트가 실패한다.
- 기록 시점은 `onResponse` 훅이다(응답을 보낸 뒤 쓰므로 응답 지연이 없다). 실패와 거부도 기록하며, `outcome`은 이렇게 정한다.

  | 상태 코드 | `outcome` |
  |---|---|
  | 2xx | `success` |
  | 401, 403, 404(권한) | `denied` |
  | 그 밖 | `failure` |

**기록할 것**

| 분류 | 예 | 메모 |
|---|---|---|
| auth | 로그인 성공·실패(비밀번호·패스키), 로그아웃, 비밀번호 변경, 패스키 등록·삭제, 토큰 발급·폐기 | 로그인 실패는 시도한 login(소문자, 64자까지)만 남긴다. 비밀번호는 남기지 않는다 |
| read | 객체 상세(`GET /objects/:oid`), DDL, **행 데이터 미리보기**, 정의서 내보내기, 비교 결과·내보내기, 검색(질의 길이만, 질의어는 남기지 않음), 의존성, 변경 목록, MCP 도구 호출(도구 이름, 연결, 대상) | 열·키·인덱스 하위 조회처럼 한 화면이 여러 번 부르는 보조 GET은 `skip` |
| write | overlay·열 overlay·관계·즐겨찾기·다이어그램 생성·수정·삭제, 수집 시작, 비교 CRUD | 바뀐 필드 이름만 남긴다(`details.fields`). 값은 남기지 않는다 |
| admin | 연결 생성·수정·보관·삭제, 권한(grants) 변경, 사용자 생성·수정·비활성·비밀번호 재설정, 사용자 패스키 모두 삭제, 의미 검색 켜기·끄기, **감사 로그 조회 자체** | 연결 비밀번호 필드는 "변경됨"만 표시한다 |

**기록하지 않는 것**
- `/health`, 정적 파일, `GET /auth/me`, 목록용 보조 조회.

**MCP**
- `/mcp` HTTP 요청 하나를 기록하는 대신 도구 호출마다 1건을 남긴다. `action`은 `mcp.<도구>`이고, `connectionId`와 `target`은 인자에서 가져오며, `authMethod`는 `token`이다.

**값을 남기지 않는 규칙** (테스트로 강제)
- 요청 본문, 쿼리 값, 쿠키, Authorization 헤더는 저장하지 않는다.
- `details`에는 미리 정한 키만 넣는다. 테스트가 이 키 목록 밖의 값이 없는지 확인한다.
- 비밀번호, 토큰, 패스키 자격증명, 미리보기 행 값이 감사 행 어디에도 나오지 않는지 테스트로 확인한다.

## 2. 저장 (migration 0007)

- `audit_log`

  | 열 | 내용 |
  |---|---|
  | `id` bigint identity | |
  | `at` timestamptz | |
  | `action`, `category`, `outcome` | |
  | `actor_user_id uuid` | FK 없음. 사용자가 삭제돼도 기록은 남겨야 하기 때문이다 |
  | `actor_login` | 그 시점의 login |
  | `auth_method` | |
  | `token_prefix` | |
  | `connection_id uuid` | FK 없음 |
  | `target` | |
  | `method`, `route`, `status` | |
  | `ip inet` | |
  | `user_agent` | 256자까지 |
  | `details jsonb` | |

- 인덱스: `(at desc)`, `(actor_user_id, at desc)`, `(connection_id, at desc)`, `(action, at desc)`.
- **append-only를 DB에서 강제한다.**
  - `BEFORE UPDATE OR DELETE` 트리거가 예외를 던진다. 단, 보존 정리 함수 안에서 `SET LOCAL gptdba.audit_purge = 'on'`을 켰을 때의 DELETE만 허용한다.
  - `BEFORE TRUNCATE` 트리거도 예외를 던진다.
- **한계**: 테이블 소유자(앱 role)는 트리거를 끌 수 있다. 완전한 WORM은 별도 role이나 외부 수집기가 필요하다. 이것은 runbook에 적는다. 위조 탐지용 해시 체인은 범위 밖이다.
- **보존**
  - `GPTDBA_AUDIT_RETENTION_DAYS` 기본 365일, 최소 30일.
  - 하루 한 번 정리한다(수집기 lease를 가진 인스턴스, 기존 retention 루프 옆). `at < now() - retention`인 행을 1만 건씩 지운다.
- **쓰기**
  - 요청마다 insert 1건이다.
  - 실패하면 서버 로그에 error를 남기고 응답에는 영향을 주지 않는다(best effort). 실패 횟수 카운터는 health에 노출하지 않고 로그로만 본다.
  - 작은 메모리 큐로 묶어 쓴다. 최대 100건 또는 1초마다 내보내고, 종료할 때 flush한다.

## 3. API·화면

- `GET /api/v1/admin/audit`: 시스템 관리자만 쓸 수 있다.
  - 필터: user(id 또는 login), connection, category, action, outcome, from, to.
  - id 기준 keyset 페이지이고 limit은 1~500(기본 100)이다.
  - 응답은 `AuditListResponse`이고, 이 조회 자체도 기록한다.
- `GET /api/v1/admin/audit/export?…`: CSV(UTF-8 BOM, 엑셀 호환)로 내보낸다. 수식 주입을 막기 위해 `= + - @`로 시작하는 셀 앞에 `'`를 붙인다. 최대 10만 행.
- 웹: 관리 메뉴에 "감사 로그"를 둔다.
  - 필터 폼, 표(시각, 사용자, 인증 수단, 분류, 동작, 결과, 연결, 대상, IP), "더 보기", CSV 내보내기.
  - 행을 펼치면 `details`를 보여 준다.
- API 토큰으로는 접근할 수 없다(관리 라우트이므로 403). 패스키 등록 강제 규칙도 그대로 적용된다.

## 4. 범위 밖

- 해시 체인으로 위조 탐지.
- 외부 SIEM 전송.
- 사용자별 "내 활동" 화면.
- 실시간 알림.

## 5. 구현 메모

구현은 core·server까지이며 웹 화면은 별도 작업이다. 설계에서 더 정한 것만 적는다.

- **구조**: `packages/core`에 포트 `AuditStore`·`AuditSink`(`ports/auditLog.ts`), 묶음 쓰기 `BatchingAuditSink`(`services/auditSink.ts`), 메모리 구현 `InMemoryAuditStore`와 공용 계약 테스트 `describeAuditStoreContract`(`testing`)를 둔다. PG 구현은 `store/postgres/postgresAuditStore.ts`. 서버는 `AuthDeps.audit`(sink, store, retentionDays)로 받으며, 없으면 기록과 `/admin/audit` 라우트가 모두 없다.
- **기록 흐름**: `http/auditRules.ts`(분류표) → `http/auditHooks.ts`(`onResponse`로 이벤트 생성, `onSend`로 생성된 리소스 id만 골라냄) → `BatchingAuditSink`(100건 또는 1초, 종료 시 flush, 큐 1만 건 초과 시 가장 오래된 것부터 버리고 error 로그) → `AuditStore`.
- **분류표는 fail closed**: 테스트가 `app.apiRoutes`(HEAD 포함)를 모두 열거해 미분류 라우트와, 존재하지 않는 라우트를 가리키는 낡은 규칙을 모두 실패시킨다. 런타임에 미분류 라우트가 와도 `unclassified` 이벤트로 남긴다.
- **outcome**: 400 미만은 `success`(설계 표의 2xx에 3xx 포함), 401·403은 `denied`, 404는 연결 라우트(`config.access` 있음)에서만 `denied`(권한이 없으면 404로 보이므로), 그 밖은 `failure`.
- **주체**: 로그인 핸들러가 성공 시 `request.user`를 채워 로그인 이벤트에도 사용자가 남는다. 토큰 요청은 `authMethod=token`+`tokenPrefix`, 세션은 세션의 방식, 로그인 라우트는 규칙의 방식(`password`/`passkey`), 인증 전 거부는 `none`. 비밀번호 로그인 실패는 시도한 login만(소문자·trim·64자) 남긴다. 패스키 로그인 실패는 login을 알 수 없어 null이다.
- **속도 제한에 걸린 로그인(429)은 기록하지 않는다**: 공개 엔드포인트라 스프레이가 감사 테이블을 채우는 것을 막기 위해서다. 제한에 걸리기 전 실패 시도는 모두 기록된다.
- **details 허용 키**: `fields`(바꾼 필드 이름, 규칙별 후보 목록과의 교집합), `format`(xlsx/md), `queryLength`, `hard`, `enabled`, `grantCount`, `collectionId`·`fromCollection`·`toCollection`(UUID 형식만), `tool`, `depth`. 목록은 `AUDIT_DETAIL_KEYS`이며 `sanitizeDetails`가 그 밖의 키·값을 버린다. 모든 문자열은 제어문자(NUL 포함)를 지우고 길이를 자른다(Postgres가 NUL을 거부해 묶음 전체가 실패하는 일을 막는다).
- **생성된 리소스의 target**: 연결·사용자·토큰·수집·관계·다이어그램·비교 생성은 응답 본문에서 id만 읽는다(토큰 생성 응답의 secret은 읽지도 저장하지도 않는다).
- **DB**: 0007에서 트리거 함수가 UPDATE·TRUNCATE를 항상, DELETE를 `gptdba.audit_purge='on'`이 아니면 막는다. 정리 함수 `audit_purge(cutoff, batch)`는 마이그레이션 시점의 스키마 이름을 박아 만들어서 `search_path`에 의존하지 않고, 지운 뒤 스위치를 `off`로 되돌린다. 입력 잘못(uuid·inet 형식)이 묶음 전체를 실패시키지 않도록 훅이 연결 id(UUID)·ip(`net.isIP`)를 검증해서 넣는다.
- **보존 작업**: `AuditPurgeJob`은 `CollectorRunner`라서 기존 `combineCollectorRunners`로 수집기 lease 보유자에서만 돌고(활성화 즉시 1회, 이후 24시간마다), 1만 건씩 0건이 될 때까지 지운다. `GPTDBA_AUDIT_RETENTION_DAYS`는 정수 30 이상, 아니면 시작 거부.
- **조회**: 조회 전에 sink를 flush해서 방금 일어난 일도 검색된다. 응답은 `cache-control: no-store`. 사용자 필터는 uuid면 `actor_user_id`, 아니면 소문자 `actor_login`(실패한 로그인 시도 포함)과 비교한다. CSV는 500건씩 페이지를 읽어 스트리밍하고, 파일 이름은 `audit-YYYY-MM-DD.csv`(`filename`과 `filename*`). 수식 방지는 모든 셀에 적용한다.
- **MCP**: 도구 호출마다 1건(`mcp.<도구>`, route `/mcp`, status 200 또는 오류 상태). 도구 오류는 HTTP와 같은 규칙으로 outcome을 정한다(없는 객체는 `denied`). 인자에서는 `connectionId`, `objectId`/`objectIds`(앞 5개)/`schemaId`만 target으로 쓰고 검색어는 길이만 남긴다. `/mcp` HTTP 요청 자체는 `/api`가 아니라 기록되지 않는다.
- **한계**: 위 설계의 한계(소유자·같은 role의 세션이 트리거 스위치를 우회할 수 있음)는 `docs/runbooks/deploy.md` §7에 적었다. 강제 종료 시 마지막 1초 이내 기록 손실, 큐가 가득 차면 가장 오래된 기록 손실.

### codex 리뷰 반영 (2026-10-23)

- **로그인 필터 인덱스(낮음)**: 원래는 `lower(actor_login)` 검색이 테이블 전체를 읽었다. 그래서 `audit_log_login_idx (lower(actor_login), at desc)`를 추가하고, 이 인덱스가 있는지 테스트로 확인한다.
- **삭제 스위치(GUC)를 위조할 수 있음(중간, 한계로 둠)**
  - 앱 role로 접속하면 `SET gptdba.audit_purge = 'on'` 뒤에 DELETE를 할 수 있다.
  - 앱 role은 테이블 소유자라 트리거 자체도 끌 수 있다. 그래서 role이 하나인 구조에서는 위조할 수 없는 경계를 만들 수 없다.
  - **제대로 막는 방법(후속)**: 감사 테이블 소유와 정리는 별도 role(`gptdba_audit_owner`)이 맡고, 정리는 그 role 소유의 `SECURITY DEFINER` 함수만 하게 한다. 앱 role에는 INSERT·SELECT와 그 함수의 EXECUTE만 준다. 이렇게 하려면 DB에 role을 만들 권한이 필요하다(운영 DB 관리자 작업).
