# GPTWEB-26 AI 에이전트용 MCP 서버·읽기 API

- 상태: 구현 중 (브랜치 `feat/gptweb-26-mcp`)
- 완료 기준
  - 사용자 토큰 기반 인증
  - 연결별 권한·프로필 필터를 웹과 똑같이 적용
  - 행 데이터를 노출하지 않음
  - 비밀번호를 노출하지 않음
- 대상 클라이언트: Claude Code, Codex 등 Streamable HTTP MCP를 쓰는 에이전트와 스크립트(REST GET)

## 1. 개인 API 토큰

- 형식: `gptdba_pat_` 뒤에 32바이트 난수를 base64url로 붙인다.
- 저장
  - 원문은 저장하지 않는다. SHA-256 해시만 저장한다(엔트로피가 높으므로 해시면 충분하다).
  - 원문은 만들 때 한 번만 보여 준다.
- 테이블 `api_tokens`(migration 0004)

  | 열 | 내용 |
  |---|---|
  | `id` uuid | |
  | `user_id` | `users`를 참조, 사용자를 지우면 같이 지운다(`cascade`) |
  | `name` | |
  | `token_hash` bytea | 32바이트, 유일 |
  | `prefix` | 표시용 앞부분(`gptdba_pat_` + 4자) |
  | `scopes text[]` | `{read}` |
  | `created_at`, `expires_at`, `last_used_at`, `revoked_at` | |

- 기간
  - 만료는 1~365일이고, 기본은 90일이다.
  - 사용자당 활성 토큰은 20개까지다.
  - `last_used_at`은 1분 단위로만 갱신한다(쓰기 부하를 줄이기 위해).
- 관리 API: 쿠키 세션 전용이다. 토큰으로는 토큰을 만들거나 지울 수 없다.
  - `GET /api/v1/me/tokens`
  - `POST /api/v1/me/tokens`(`ApiTokenCreateDto`, 응답 `ApiTokenCreatedDto`)
  - `DELETE /api/v1/me/tokens/:id`(폐기)
- 무효가 되는 경우(모두 401): 토큰이 만료되거나 폐기됐을 때, 사용자가 비활성일 때, 사용자를 지웠을 때.
- 관리자가 사용자를 비활성으로 만들면 그 사용자의 토큰도 바로 무효다. 매 요청마다 사용자 상태를 확인한다.

## 2. 토큰으로 할 수 있는 것 (읽기 전용 화이트리스트)

**인증**
- 헤더는 `Authorization: Bearer gptdba_pat_…`다.
- 쿠키와 Bearer를 함께 보내면 400이다. 어느 신원인지 모호하기 때문이다.
- Bearer 요청에는 쿠키가 없다. 그래서 CSRF 대상이 아니고, Origin 검사도 GET만 허용하는 규칙으로 대신한다.

**허용**
- `GET`/`HEAD` 요청 가운데 아래만 허용한다.
  - 연결 라우트 중 `config.access === "read"`인 것. 미리보기(`preview`), 편집(`edit`), 수집(`collect`), 관리(`admin`)는 403 `TOKEN_SCOPE`다.
  - `GET /api/v1/connections`(목록), `GET /api/v1/me`.
  - `GET /api/v1/connections/:cid`: 연결 DTO에는 원래 비밀번호가 없다(GPTWEB-6).
- `/mcp`(POST, Streamable HTTP).

**거부** (403 `TOKEN_SCOPE`)
- 위에 없는 모든 경로. 예: `/admin/*`, `/me/tokens*`, 로그아웃, 비밀번호 변경, 쓰기 요청 전부.
- 이 판단은 라우트 등록 정보(`config.access`)로 한다. 새 라우트는 기본적으로 거부된다(fail closed).

**권한**
- 토큰 사용자의 연결 권한을 그대로 쓴다. `permissions.assert`와 서비스 코드가 웹과 같다.
- 행 데이터 미리보기는 사용자가 `can_preview` 권한을 가졌더라도 토큰으로는 막는다.

## 3. MCP 서버

- 엔드포인트는 `POST /mcp`다. `@modelcontextprotocol/sdk`의 Streamable HTTP를 무상태 모드로 쓴다. 요청마다 서버 인스턴스를 만들고, 세션 id는 쓰지 않는다.
- `GET /mcp`와 `DELETE /mcp`는 405다.
- 인증은 Bearer 토큰만 받고, 쿠키 세션은 받지 않는다. 브라우저에서 CSRF로 악용되는 경로를 원천 차단하기 위해서다.
- 도구: 모두 `readOnlyHint: true`이고, 내부에서 기존 서비스를 actor = 토큰 사용자로 호출한다.

  | 도구 | 인자 | 내용 |
  |---|---|---|
  | `list_connections` | — | 읽을 수 있는 연결(id, 이름, DB 종류, 최신 수집 시각) |
  | `list_schemas` | connectionId | 스키마 목록 |
  | `search_objects` | connectionId, query, kinds?, limit≤50 | 웹 검색과 같은 서비스(정확·부분, 연결이 의미 검색을 켰으면 하이브리드) |
  | `list_objects` | connectionId, schemaId?, kinds?, cursor?, limit≤200 | 객체 목록 페이지 |
  | `get_object` | connectionId, objectId | 객체 요약 + 팀 설명·메모·태그 + 열(+열 팀 설명·개인정보 표시) + PK·FK·인덱스 + 가상 FK |
  | `get_relationships` | connectionId, objectIds[], depth 0..2 | FK·가상 FK 이웃(ERD 그래프 서비스) |
  | `get_dependencies` | connectionId, objectId, depth 1..3 | GPTWEB-25 |
  | `get_ddl` | connectionId, objectId | DDL(원본 DB에서 실시간 생성, 행 데이터 없음) |
  | `get_schema_changes` | connectionId, from?, to?, limit≤200 | GPTWEB-23 |

- 결과는 JSON `structuredContent`와, 같은 내용의 text content로 돌려준다.
- 결과 하나는 256KB를 넘지 않게 자른다. 잘렸으면 `truncated: true`와 다음 커서를 준다.
- 오류는 MCP 도구 오류(`isError: true`)로 돌려주고, 메시지는 기존 HTTP 오류 문구를 쓴다. 권한이 없거나 연결을 모를 때는 "not found"로 웹과 같게 맞춘다.
- 서버 instructions에는 데이터 모델(연결 → 스키마 → 객체, overlay 우선, `parsed` 의존성은 추정)과 사용 순서(`list_connections` → `search_objects` → `get_object`)를 짧게 안내한다.

## 4. 운영

- Sablier는 컨테이너가 잠들어 있으면 HTML 대기 페이지를 돌려준다. 이 페이지는 API 클라이언트를 깨뜨린다.
  - 그래서 `/mcp`와 `/api/` 경로는 blocking 전략 미들웨어(`sablier-gptdba-blocking`, 최대 60초 대기)를 쓰는 별도 라우터로 보낸다.
  - 페이지 경로는 지금처럼 dynamic(대기 화면)을 쓴다.
- 클라이언트 설정 예시는 runbook `docs/runbooks/mcp.md`에 둔다.
  - Claude Code: `claude mcp add --transport http gptdba https://gptdba.devfor.link/mcp --header "Authorization: Bearer $GPTDBA_TOKEN"`
  - Codex: `config.toml`의 `bearer_token_env_var`

## 5. 웹

- 계정 화면에 "API 토큰" 절을 둔다.
  - 목록: 이름, 앞부분, 만든 날, 만료일, 마지막 사용, 상태.
  - 만들기: 이름과 기간(30, 90, 365일)을 정하면 원문을 한 번만 보여 준다. "복사" 버튼과 "다시 볼 수 없습니다"라는 경고를 붙인다.
  - 폐기: 확인 대화상자를 거친다.
- MCP 설정 예시 링크와 문구를 둔다.

## 6. 범위 밖

- OAuth 2.1 MCP 인가(동적 클라이언트 등록). 지금은 Bearer 토큰만 쓴다.
- 토큰 범위 세분화(연결별 토큰).
- 토큰 사용 감사 로그(GPTWEB-31).
- 사용량 제한은 전역 Traefik ratelimit만 쓴다.

## 7. 구현 메모

설계 §1~§3을 그대로 구현했고, 아래는 설계에 없던 결정이다.

**구조**
- 포트 `ApiTokenStore`와 서비스 `ApiTokenService`는 `packages/core`에 둔다. 메모리 구현과 계약 테스트(`describeApiTokenContract`)도 core, PostgreSQL 구현은 `apps/server`(`postgresApiTokenStore.ts`)다. 세션·사용자와 같은 방식이다.
- MCP는 `apps/server/src/mcp/`(도구, 결과 처리)와 `src/http/mcpRoutes.ts`(Fastify 연결)다. 도구는 `registerCollectionRoutes`가 만든 서비스 인스턴스를 그대로 쓴다. 그래서 원본 DB 호출 동시성 상한이 웹과 공유된다.
- 요청 하나에 `McpServer`와 `StreamableHTTPServerTransport`를 새로 만들고(`sessionIdGenerator: undefined`, `enableJsonResponse: true`), `reply.hijack()` 후 raw 요청·응답에 넘긴다. 이미 파싱된 본문을 같이 넘긴다.
- SDK `@modelcontextprotocol/sdk@1.32.1`과 `zod@4.6.7`을 정확한 버전으로 고정했다(SDK의 zod peer는 `^3.25 || ^4.0`).

**인증·범위 (보안 결정)**
- `/me`는 실제 경로가 `GET /api/v1/auth/me`라서 그것을 허용한다(새 별칭 라우트를 만들지 않았다).
- 범위 판단은 `tokenScope.ts`의 `bearerMayCall(method, 라우트 URL 템플릿, config.access)` 한 곳이다. 요청 URL이 아니라 라우트 등록 정보로 판단하므로 `/x/../` 같은 경로 변형이 통하지 않는다. 등록되지 않은 경로도 403이다.
- `app.apiRoutes`에 모든 `/api/v1` 라우트를 모으고, 테스트가 전부를 Bearer로 실제 호출해 "허용 규칙에 맞는 것만 403이 아니다"를 확인한다. 새 라우트가 허용 규칙을 만족하지 않으면 자동으로 닫힌 채로 남고, 만족하면 테스트의 규칙과 어긋나지 않는 한 열린다. 규칙 자체를 바꾸려면 테스트의 규칙도 바꿔야 한다.
- Bearer 헤더가 있으면 Origin(CSRF) 검사 대신 범위 검사를 쓴다. 쿠키가 없으므로 위조할 대상이 없고, 쓰기는 어차피 403이다. 로그인 같은 공개 경로도 Bearer가 붙으면 범위 검사를 거쳐 403이다(토큰으로 세션을 만들지 못한다). `/api/v1/health`만 예외다.
- 쿠키 이름의 세션 쿠키가 있으면(값이 비어 있어도) Bearer와 함께 400 `AMBIGUOUS_AUTH`다. `/mcp`에서 쿠키만 있으면 401이다.
- 순서는 400(모호) → 401(토큰 무효) → 403(범위) → 404(연결 권한)다. 인증 안 된 호출자에게 라우트 표를 보여 주지 않는다.
- 토큰 검색은 해시 인덱스 조회 후 서비스에서 `timingSafeEqual`로 한 번 더 비교한다. 형식(`gptdba_pat_` + 43자 base64url)이 맞지 않으면 DB를 조회하지 않는다.
- `last_used_at`은 서비스에서 1분 이내면 쓰지 않고, SQL도 같은 조건으로 막는다(동시 요청 중복 쓰기 방지).
- 활성 토큰 20개 제한은 `users` 행 `for update`로 사용자별 직렬화해 동시 생성에도 넘지 않는다. 한도 초과는 409 `TOKEN_LIMIT`(`TokenLimitError`)다. 끝난 지 30일 지난 토큰은 같은 트랜잭션에서 지운다. 목록은 최신 100개까지다.
- 로그: 요청 로거는 원래 헤더를 찍지 않는다. 그 위에 `*.headers.authorization` 등 중첩 경로를 redact 목록에 더했고(대문자 `Authorization` 포함), 토큰 요청의 모든 로그 줄에 `tokenId`·`tokenPrefix`가 붙는다. 원문은 로그에 없다(테스트로 확인).
- 토큰 생성 응답은 `Cache-Control: no-store`다. 응답 스키마가 필드를 화이트리스트하므로 `token_hash`는 나갈 수 없다.

**MCP 도구**
- 추가 인자: `get_schema_changes`의 `cursor`(다음 페이지용). 그 외는 §3 표와 같다. `search_objects`는 `semantic` 기본값을 건드리지 않아 연결이 의미 검색을 켰으면 웹과 똑같이 하이브리드다.
- `list_connections`는 id·이름·`adapterId`·`databaseName`·`access`·`latestCollectionAt`만 준다. 호스트·계정명은 주지 않는다.
- `get_object`는 `object`, `overlay`, `effectiveComment`, `columns`(열 overlay 포함), `primaryKeys`, `foreignKeys`, `indexes`, `relations`(가상 FK·의미 관계)로 돌려준다. 같은 `collectionId`에 고정해 읽는다.
- 256KB 제한: 결과가 크면 가장 큰 목록을 절반씩 줄이거나 긴 문자열(DDL)을 잘라 맞추고 `truncated: true`와 설명을 붙인다. `list_objects`만은 페이지 크기를 줄여 다시 조회하므로 `nextCursor`가 정확하다.
- 오류: 도메인 오류는 웹과 같은 고정 문구(`CODE: message`)로, 예상 밖 오류는 `INTERNAL_ERROR: Internal server error`로 돌려주고 자세한 내용은 서버 로그에만 남긴다. 인자 범위 위반은 SDK가 JSON-RPC 오류(InvalidParams)로 거부한다.
- 도구 목록은 서비스가 구성돼 있을 때만 나온다(`search_objects`는 검색 백엔드, `get_relationships`는 다이어그램 저장소 필요). 운영 구성에서는 9개 전부다.
- 리뷰 수정 1 (P2): `get_schema_changes`가 256KB를 넘으면 `capResult`가 목록을 절반으로 잘랐지만 `nextCursor`는 전체 페이지 기준이라, 커서를 따라가면 잘린 객체를 건너뛰었다. 이제 `result.ts`의 `fitPage(limit, fetch)`가 결과가 크면 페이지 크기를 절반씩 줄여 다시 조회한다(`list_objects`와 같은 방식을 일반화). `get_schema_changes`·`list_objects`·`search_objects`가 모두 이를 쓰고, `capResult`는 `nextCursor`가 있는 결과를 자르지 않고 오류를 던진다(커서 있는 도구가 다시 페이징을 빠뜨리는 것을 막는 가드). 테스트: 301개 변경(약 1.2KB 이름) 페이지를 커서로 따라가 모든 객체가 정확히 한 번 나오는지(memory·postgres), `capResult` 가드, `fitPage` 단위 테스트.
- 리뷰 수정 2: `SchemaChangeService.load`의 `Promise.all` 4개 읽기가 스냅샷 리더(pg 클라이언트 1개)에서 겹쳐 실행되어 pg deprecation 경고가 났다. 순차 `await`로 바꿨다. 서버 전체의 다른 `Promise.all`은 스냅샷 리더를 쓰지 않아(풀 리더·저장소별 호출) 그대로 둔다. 테스트: PostgreSQL `/changes` HTTP 테스트가 `process.on("warning")`으로 `client.query()` 경고가 없음을 확인한다.
