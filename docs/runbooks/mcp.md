# AI 에이전트용 MCP·읽기 API runbook (GPTWEB-26)

Claude Code, Codex 같은 에이전트와 스크립트가 팀의 DB 메타데이터를 읽는 방법이다. 설계 근거는 `docs/decisions/gptweb-26-mcp-server.md`.

## 1. 개인 API 토큰 만들기

1. 웹에 로그인한다.
2. 계정 화면의 "API 토큰" 절에서 이름(예: `claude-code-노트북`)과 기간(30·90·365일)을 정하고 만든다.
3. 화면에 한 번만 나오는 `gptdba_pat_…` 값을 복사한다. **다시 볼 수 없다.** 잃으면 폐기하고 새로 만든다.
4. 셸 환경 변수로 둔다(명령줄 인자나 저장소 파일에 직접 쓰지 않는다).

```bash
export GPTDBA_TOKEN='gptdba_pat_…'
```

- 토큰은 만든 사람의 권한을 그대로 따른다. 연결 권한이 바뀌거나 계정이 비활성이 되면 바로 반영된다(비활성 사용자의 토큰은 401).
- 한 사용자가 쓸 수 있는 활성 토큰은 20개까지다. 만료는 1~365일(기본 90일)이다.
- 토큰으로는 토큰을 만들거나 지울 수 없다. 그건 웹 로그인(쿠키 세션)에서만 한다.

## 2. 클라이언트 설정

주소는 `https://gptdba.devfor.link/mcp`다(Streamable HTTP, 무상태).

### Claude Code
```bash
claude mcp add --transport http gptdba https://gptdba.devfor.link/mcp \
  --header "Authorization: Bearer $GPTDBA_TOKEN"
```

### Codex (`~/.codex/config.toml`)
```toml
[mcp_servers.gptdba]
url = "https://gptdba.devfor.link/mcp"
bearer_token_env_var = "GPTDBA_TOKEN"
```

### 동작 확인 (curl)
```bash
curl -s https://gptdba.devfor.link/mcp \
  -H "Authorization: Bearer $GPTDBA_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
`401`이면 토큰이 없거나 만료·폐기됐다. `400`이면 쿠키와 토큰을 함께 보낸 것이다.

## 3. 도구

모두 읽기 전용(`readOnlyHint`)이고, 행 데이터와 비밀번호는 어디에도 나오지 않는다.

| 도구 | 용도 |
|---|---|
| `list_connections` | 읽을 수 있는 연결과 최신 수집 시각 |
| `list_schemas` | 연결의 스키마 목록 |
| `search_objects` | 이름·설명으로 객체 검색(웹 검색과 같음) |
| `list_objects` | 객체 목록(페이지 `cursor`) |
| `get_object` | 팀 설명·태그, 열, 키, 인덱스, 가상 관계 |
| `get_relationships` | FK·가상 FK 이웃 그래프(깊이 0~2) |
| `get_dependencies` | 사용하는/사용되는 객체(깊이 1~3) |
| `get_ddl` | 원본 DB에서 실시간으로 만든 DDL |
| `get_schema_changes` | 두 수집 사이의 변경(`cursor`로 다음 페이지) |

권한이 없는 연결은 "없는 연결"처럼 `not found`로 답한다. 결과 하나는 256KB 이하로 잘리고, 잘리면 `truncated: true`가 붙는다.

## 4. REST로 읽기 (스크립트)

`Authorization: Bearer …` 헤더로 아래만 쓸 수 있다.

- `GET`/`HEAD` 중 연결 라우트의 필요 권한이 `read`인 것(`/api/v1/connections/:cid/...`)
- `GET /api/v1/connections`, `GET /api/v1/auth/me`

```bash
curl -s -H "Authorization: Bearer $GPTDBA_TOKEN" https://gptdba.devfor.link/api/v1/connections
```

## 5. 토큰으로 할 수 없는 것

다음은 모두 `403 TOKEN_SCOPE`다.

- 쓰기 요청 전부(POST/PUT/PATCH/DELETE): 연결 만들기·수정, 수집 시작, 설명 편집, 즐겨찾기 등
- 행 데이터 미리보기(`/preview`): 사용자에게 미리보기 권한이 있어도 토큰으로는 막는다
- 관리자·사용자 관리·로그인·로그아웃, `/api/v1/me/tokens*`
- 위에 없는 모든 경로(새로 생긴 라우트도 기본은 거부)
- `/mcp`는 Bearer 토큰만 받는다. 쿠키 세션으로는 401이고, 쿠키와 토큰을 함께 보내면 400이다.

## 6. 폐기와 사고 대응

- 평소: 웹의 "API 토큰" 절에서 해당 토큰을 폐기한다. 바로 무효가 된다(다음 요청부터 401).
- 토큰이 새어 나갔다고 의심될 때
  1. 웹에서 그 토큰을 폐기한다(모르면 목록에서 앞부분·마지막 사용 시각으로 찾아 모두 폐기한다).
  2. 관리자가 필요하면 사용자를 비활성으로 만든다. 그 사용자의 모든 토큰과 세션이 즉시 무효가 된다.
  3. 새 토큰을 만들고 클라이언트 설정을 바꾼다.
- 토큰 원문은 서버에 없다(SHA-256 해시만 저장). 서버 로그에도 원문은 남지 않고, 토큰 id와 앞부분만 남는다.
- 토큰별 사용 감사 로그는 GPTWEB-31 범위다.

## 7. 운영 메모

- 컨테이너가 잠들어 있으면 Sablier가 HTML 대기 페이지를 돌려줘 API 클라이언트가 깨진다. `/mcp`와 `/api/`는 blocking 전략 라우터(`sablier-gptdba-blocking`, 최대 60초)로 보낸다(설계 문서 §4).
- 마이그레이션 0004(`api_tokens`)를 배포 전에 적용한다. 적용 전 서버는 `SCHEMA_OUTDATED`를 돌려준다.
