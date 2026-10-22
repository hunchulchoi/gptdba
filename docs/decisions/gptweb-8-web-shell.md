# GPTWEB-8 웹 셸·연결/스키마 객체 트리·공유 URL

- 상태: 구현됨 (브랜치 `feat/gptweb-8-web-shell`)
- 근거: ADR GPTWEB-5 §2·§5, GPTWEB-6(세션 쿠키·404/403), GPTWEB-7(읽기 API·수집 잡), GPTWEB-16 분석(웹 흐름: 트리→상세, 탭별 상태 유지)
- 완료 기준: 인덱싱 상태/빈 상태/오류 표시, 객체 직접 URL 새로고침·뒤로가기·권한 검사 정상
- 범위 밖: 검색·DDL·키/인덱스 화면(GPTWEB-9), ERD(GPTWEB-10), overlay 편집(GPTWEB-11), 연결·권한·사용자 관리 화면(별도 이슈), 운영 정적 서빙(GPTWEB-13)

## 1. 스택

| 항목 | 결정 | 이유 |
|---|---|---|
| 라우팅 | `react-router` (data router 미사용, `<BrowserRouter>` + `<Routes>`) | URL이 곧 화면 상태. 새로고침·뒤로가기·공유가 브라우저 기본 동작으로 됨 |
| 서버 상태 | `@tanstack/react-query` | 캐시·재시도·폴링(수집 진행)·쿼리 키 무효화. 직접 만들면 유지 비용이 큼 |
| 스타일 | 전역 CSS 1개 + CSS 변수(라이트/다크) | UI 라이브러리 없이 시작. 그리드는 GPTWEB-9에서 결정 |
| 문구 | `src/i18n/messages.ts`의 한국어 사전 | 팀 사용자 한국어. 키 기반이라 후속 다국어 가능 |
| 테스트 | vitest + jsdom + Testing Library, `MemoryRouter`와 가짜 `fetch` 주입 | 서버 없이 라우팅·상태 화면을 검증 |

`@gptdba/core`는 계속 **타입만** import한다(`noRuntimeCore` 테스트 유지).

## 2. URL

| 경로 | 화면 |
|---|---|
| `/login?next=<path>` | 로그인. `next`는 `/`로 시작하고 `//`·`/\`로 시작하지 않는 상대 경로만 허용(오픈 리다이렉트 방지), 아니면 `/` |
| `/` | 접근 가능한 연결 목록(`GET /connections` + `GET /auth/me`의 권한 단계) |
| `/c/:cid` | 연결 개요: 연결 정보, 최근 수집 상태, 수집 시작(collect 이상), 스키마 목록 |
| `/c/:cid/s/:schema` | 스키마의 객체를 kind별로 묶어 표시(페이지 단위 더 보기) |
| `/c/:cid/o/:oid` | 객체 상세: 이름·종류·스키마·설명(effectiveComment)·overlay 태그, table/view는 열 목록 |
| 그 외 | 404 화면 |

- 경로 세그먼트는 `encodeURIComponent`로 인코딩한다(객체 id `table:public.t0`, 스키마명에 `/`·`%` 가능).
- `?collection=<uuid>`가 있으면 모든 읽기 요청에 그대로 전달하고, 화면 안의 링크도 이 값을 유지한다. 없으면 최신 게시본. 공유 URL은 기본적으로 최신을 가리키고, 과거 수집을 보는 중이면 그 수집이 고정된 URL이 된다(화면에 "과거 수집 보는 중" 배너 + 최신으로 이동 링크).

## 3. 셸 구성

```
┌ 헤더: GPTDBA · 연결 전환 · 수집 상태 배지 · 사용자/로그아웃 ┐
├ 좌측 트리 ─────────┬ 탭 줄 (열어 본 화면, 닫기) ─────────────┤
│ 연결               │                                         │
│  └ 스키마          │   본문 (라우트)                          │
│     └ kind 그룹    │                                         │
│        └ 객체      │                                         │
└────────────────────┴─────────────────────────────────────────┘
```

- **트리**: 현재 연결의 스키마(`GET schemas`) → 펼치면 `GET objects?schema=` 페이지(500개)를 받아 kind별 그룹(`table, view, procedure, function, package, trigger, sequence` 순, 객체가 있는 kind만) → 객체 링크. `nextCursor`가 있으면 "더 보기". 현재 URL의 스키마·객체는 자동으로 펼치고 강조한다.
- **탭**: 화면 = `{ path, title }`. 객체·스키마·연결 화면을 열면 탭에 추가(같은 path면 재사용), 닫기 가능, 최대 12개(가장 오래된 것부터 제거), `sessionStorage`에 저장(창별 상태). 활성 탭은 현재 URL. GPTWEB-10의 ERD 탭도 같은 모델(경로 `/c/:cid/d/:did`)로 붙는다.
- 탭·트리 펼침은 화면 상태일 뿐, 공유되는 상태는 URL뿐이다.

## 4. 상태 표시

| 상황 | API 신호 | 화면 |
|---|---|---|
| 미로그인/세션 만료 | 401 | `/login?next=<현재 경로+쿼리>`로 이동, 로그인 후 복귀 |
| 연결 없음·권한 없음 | 404 | "연결을 찾을 수 없거나 접근 권한이 없습니다" (둘을 구분하지 않음 — 서버 규칙과 동일) |
| 권한 단계 부족 | 403 `FORBIDDEN` | "권한이 부족합니다" |
| 수집 전 | 연결 200 + 읽기 404 `NOT_FOUND` + 수집 이력 0건 | "아직 수집하지 않았습니다" + 수집 시작 버튼(collect 이상만) |
| 수집 중 | 최근 수집 `pending/running` | 단계(`phase`) 표시, 2초 폴링, 끝나면 읽기 쿼리 무효화. 이전 게시본이 있으면 그대로 보여 줌 |
| 수집 실패 | 최근 수집 `failed` | 고정 오류 문구(`errorMessage`)와 시각. 이전 게시본이 있으면 계속 표시 |
| 수집 성공 | `succeeded` | 완료 시각·객체/열/FK 건수 |
| 객체 없음 | 읽기 200, 빈 목록 | 빈 상태 문구 |
| 객체 id 없음(재수집 후 사라짐 등) | 객체 404 | "이 수집에 해당 객체가 없습니다" + 연결 개요 링크 |
| 네트워크/5xx | fetch 실패·5xx | 오류 문구 + 다시 시도 |

수집 상태 배지는 `GET collections?limit=1`(가장 최근 실행)을 쓴다. 게시본 존재 여부는 `GET schemas`의 성공/404로 판단한다.

## 5. API 클라이언트

`src/api/http.ts`: `fetch` 주입형. JSON 요청에 `credentials: "same-origin"`. 비 2xx는 `ApiRequestError { status, code, message }`(본문이 ApiError가 아니면 `HTTP_<status>`). 네트워크 오류는 `status: 0, code: "NETWORK"`. 401은 전역 핸들러가 로그인으로 보낸다(react-query `QueryCache`/`MutationCache` onError).

`src/api/endpoints.ts`: 경로 빌더(인코딩·`collection` 전달)와 엔드포인트 함수. DTO는 `@gptdba/core` 타입.

## 6. 서버

변경 없음. 개발은 Vite 프록시(`/api` → 8787)로 같은 출처가 되어 세션 쿠키·CSRF(Origin) 검사가 그대로 통과한다. 운영의 정적 파일 서빙·SPA fallback은 GPTWEB-13.

## 7. 구현 메모

- 경로의 `:schema`는 스키마 **id**(`schema:public`)다(`GET objects?schema=`가 id를 받음). 화면 제목은 스키마 목록에서 이름으로 바꾼다.
- id 파싱은 `src/routeIds.ts` 한 곳: `location.pathname`을 세그먼트로 나눠 **한 번만** 디코드한다. `useParams`는 `%252F`를 두 번 풀어 다른 객체를 가리킬 수 있어 쓰지 않는다.
- `?collection=`은 UUID일 때만 수집 고정으로 취급한다. 그 밖의 값은 서버로 보내지 않고 "해당 수집을 찾을 수 없습니다"를 보여 준다. 쿼리 키에서 "최신"은 `null`.
- 수집 감시: 진행 중→종료 전이뿐 아니라 **최신 성공 수집 id가 바뀌면** 읽기 쿼리를 무효화한다(폴링 사이에 끝난 빠른 수집). 이 브라우저에서 시작한 수집은 해당 id의 종료 상태를 볼 때까지 폴링한다.
- 수집 시작 오류: 403 → 권한 부족 + `/auth/me` 재조회, 409 → 진행 중 + 이력 재조회, 429·503 → 고정 문구.
- 탭 저장 키는 사용자별 `gptdba.tabs.<userId>`(세션 만료 후 다른 사용자가 로그인해도 이전 사용자의 제목·경로가 보이지 않음). 저장소 접근은 모두 try/catch.
- 로그아웃은 204·401일 때만 상태를 지우고 로그인으로 간다. 네트워크 오류·5xx는 오류를 보이고 머문다(쿠키가 살아 있는데 로그아웃된 것처럼 보이지 않게).
- 트리 펼침 상태는 (연결, 수집) 단위. 현재 객체의 조상은 항상 펼친다. 첫 페이지(500개)에 없는 현재 객체도 해당 kind 그룹에 합쳐 강조한다.
- react-query `retry: false`(사용자가 "다시 시도"), `staleTime` 10초.

## 8. 검증

- 단위·컴포넌트 82개(jsdom + `MemoryRouter` + 가짜 fetch). 핵심 수정은 의도적으로 망가뜨려 테스트가 잡는지 확인(mutation check).
- 실제 서버 수동 점검: 스테이지 PG 임시 앱 스키마 + 테스트 PostgreSQL(`pos_scm`, 읽기 전용) 연결, headless Chrome(Playwright)으로 로그인 리다이렉트·수집 전/중/완료·read 사용자 버튼 숨김·없는 연결·트리·새로고침·뒤로가기·공유 URL을 확인. 페이지 오류 0.
- codex 교차 리뷰 2회(1차 9건 수정).
