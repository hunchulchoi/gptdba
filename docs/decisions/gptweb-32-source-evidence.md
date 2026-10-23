# GPTWEB-32 AI 분류용 소스·의존성 근거 추출

- 상태: 구현됨 (브랜치 `feat/gptweb-32-source-evidence`)
- 근거: GPTWEB-20(어댑터 `getObjectSource` capability), GPTWEB-21(MariaDB), GPTWEB-25(의존성 수집·`referenceParser`)
- 후속: GPTWEB-33(AI 분류)이 이 근거를 보강 단계 입력으로 쓴다. GPTWEB-34(캐시·예산·전송 정책)가 `sourceHash`·`extractorVersion`을 캐시 키에 넣는다.
- 완료 기준
  - 객체·연결·소스 해시·추출 버전·근거 위치(줄 범위)를 추적한다.
  - 부분 분석·잘림·권한 부족·미지원을 상태로 구분해 표시한다.
  - GPTWEB-25 의존성 수집을 다시 구현하지 않는다. 카탈로그 간선을 먼저 쓰고, 소스 파싱은 같은 `referenceParser`를 재사용한다.

## 1. 원칙

- **원본 수집과 AI 전송을 분리한다.** 이 이슈는 외부로 아무것도 보내지 않는다. 원본 소스는 필요할 때 원본 DB에서 읽고(`getObjectSource`, DDL 화면과 같은 경로), 메모리에서 근거를 추출한 뒤 **정제된 근거만** 앱 DB에 저장한다. 원본 소스 전문은 저장하지 않는다.
- 행 데이터는 읽지 않는다. 미리보기 경로를 쓰지 않는다.
- 소스 안의 주석·문자열은 데이터다. 추출기는 내용을 해석해 실행하지 않는다(정적 토큰 스캔만).
- 동적 SQL(`EXECUTE IMMEDIATE`, `EXECUTE format(...)`, `PREPARE ... FROM`, `EXECUTE` 문자열)은 위치만 표시하고, 문자열 안의 이름을 확정 관계로 취급하지 않는다.

## 2. 근거 모델 (core 순수 함수, `packages/core/src/domain/sourceEvidence.ts`)

```ts
export const EVIDENCE_EXTRACTOR_VERSION = 1;

type EvidenceStatus =
  | "complete"          // 소스 전체를 분석함
  | "partial"           // 일부 단위만 분석(단위 수 상한) 또는 해석 못한 문법 포함
  | "truncated"         // 소스가 바이트 상한을 넘어 앞부분만 분석
  | "no_source"         // 소스가 없는 종류(table 등) — 카탈로그 의존성만
  | "unsupported"       // 어댑터가 이 종류의 소스를 못 줌
  | "permission_denied" // 원본 DB 권한 부족(GPTWEB-36 PERMISSION_DENIED)
  | "failed";           // 연결 실패·타임아웃 등(코드만 기록)

interface EvidenceReference {
  objectId: string;
  origin: "catalog" | "parsed";
  estimated: boolean;          // parsed 이면 true. catalog 와 겹치면 catalog 로 합치고 false
  lines: number[];             // 소스에서 처음 언급된 줄(1부터), 최대 5개. catalog 전용이면 []
}

interface EvidenceStatement {
  kind: "select" | "insert" | "update" | "delete" | "merge" | "call" | "other";
  line: number;                // 시작 줄
  snippet: string;             // 정제된 문장 앞부분, 최대 snippetChars 자
  objectIds: string[];         // 이 문장이 언급한 수집 객체
}

interface EvidenceUnit {
  name: string;                // 객체 이름 또는 패키지 안 루틴 이름
  startLine: number; endLine: number;
  references: EvidenceReference[];
  statements: EvidenceStatement[];   // 최대 maxStatementsPerUnit
  comments: { line: number; text: string }[]; // 정제된 주석, 각 최대 commentChars 자, 최대 maxCommentsPerUnit
  dynamicSqlLines: number[];
  truncated: boolean;          // 이 단위에서 문장·주석 상한에 걸림
}

interface SourceEvidence {
  objectId: string;
  extractorVersion: number;
  sourceHash?: string;          // 원본 소스 sha256 hex (서버가 계산해 넣음). no_source/실패면 없음
  sourceBytes?: number;
  status: EvidenceStatus;
  errorCode?: string;           // permission_denied/failed 일 때 안정 코드만
  references: EvidenceReference[]; // 객체 전체 합계(catalog 우선 + parsed 추정)
  units: EvidenceUnit[];
  redactions: number;           // 정제한 리터럴·패턴 수
}
```

- `extractSourceEvidence(input)` 입력: `{ object: {id, schemaName, name, kind}, dialect, source?: string, catalogReferences: string[] (GPTWEB-25 catalog 간선의 target), resolver: ReferenceResolver, limits }`. 해시는 넣지 않는다(서버가 계산). 순수·결정적이다.
- **단위 분리**: Oracle `PACKAGE BODY`는 `PROCEDURE x`/`FUNCTION x` 선언 단위로 나눈다(중첩 깊이 0 기준 휴리스틱, 실패하면 단일 단위 + `partial`). 그 외는 단일 단위.
- **참조**: 카탈로그 간선을 먼저 넣는다(`catalog`, `estimated:false`). 소스를 줄 단위 위치와 함께 해석해 카탈로그에 없는 대상은 `parsed`·`estimated:true`로 추가한다. 위치 추적을 위해 `referenceParser`에 **위치를 돌려주는 변형**(`resolveWithPositions` 또는 콜백)을 추가하고 기존 스캐너를 재사용한다. 스캐너를 복제하지 않는다.
- **문장**: 주석·문자열을 건너뛰며 `SELECT/INSERT/UPDATE/DELETE/MERGE/CALL` 키워드 시작을 찾고, 그 지점부터 `;` 또는 snippetChars 까지를 정제한 스니펫으로 남긴다. 스니펫은 공백을 하나로 접는다.
- **정제(`redactSourceText`)**: 저장·전송되는 모든 텍스트(스니펫·주석)에 적용한다.
  - 문자열 리터럴 내용 → `'?'` (따옴표 식별자는 유지).
  - 비밀 패턴: `IDENTIFIED BY <x>`, `password|passwd|pwd|secret|token|api_key` `[:=]` 값 → `***`.
  - 개인정보 패턴(주석 포함): 이메일, 주민번호 `\d{6}-?[1-4]\d{6}`, 전화 `01\d-?\d{3,4}-?\d{4}`, 카드 16자리, 9자리 이상 숫자열 → `***`.
  - 정제 건수를 `redactions`에 더한다.
- **상한(`EvidenceLimits`, 기본값)**: `maxSourceBytes 262144`(넘으면 앞부분만 + `truncated`), `maxUnits 50`, `maxStatementsPerUnit 30`, `snippetChars 300`, `maxCommentsPerUnit 20`, `commentChars 200`. 저장 JSON 전체 크기 상한 `maxEvidenceBytes 65536`을 넘으면 뒤 단위부터 버리고 `partial`.

## 3. 저장 (migration 0010, 스키마 버전 10)

`source_evidence`
| 열 | 내용 |
|---|---|
| `connection_id` | FK connections on delete cascade |
| `object_id` | 수집 객체 id(수집과 무관한 키) |
| `collection_id` | 추출에 쓴 수집(참고·stale 판정) |
| `status` | §2 상태 |
| `source_hash` | null 가능 |
| `extractor_version` | int |
| `evidence` | jsonb, §2 `SourceEvidence` (원본 소스 전문 없음) |
| `extracted_at`, `extracted_by` | 사용자 id 또는 null(워커) |

- PK `(connection_id, object_id)`. 다시 추출하면 덮어쓴다.
- 최신 수집에 없는 객체의 근거는 조회 시 404이고, 수집 게시 후 정리(최신 수집에 없는 object_id 삭제)한다.
- 저장소 포트 `SourceEvidenceRepository`(core): `get`, `put`, `deleteMissing(connectionId, keepObjectIds)`.

## 4. 서버

- `EvidenceService`
  - `get(actor, cid, oid)`: read 권한. 저장된 근거 + `stale`(저장된 `collection_id`가 최신 수집과 다르거나 `extractor_version`이 현재보다 낮음).
  - `extract(actor, cid, oid)`: read 권한(DDL을 볼 수 있는 사람이면 근거도 만들 수 있다). 권한·연결·어댑터 조회를 먼저 끝내고 스냅샷을 연다(풀 데드락 규칙). 원본 DB 호출은 `SourceService`와 같은 세마포어·타임아웃을 쓴다. 원본 오류는 상태로 저장한다(`permission_denied`/`failed` + 코드). 앱 오류만 throw.
  - `extractForWorker(cid, oid)`: 사람 없이 쓰는 내부 진입점(GPTWEB-33 워커용). 권한 검사 대신 호출자가 범위를 보장한다.
  - 소스가 없는 종류(table 등)는 원본 DB를 부르지 않고 카탈로그 의존성만으로 `no_source` 근거를 만든다.
- API
  - `GET /api/v1/connections/:cid/objects/:oid/evidence` → `SourceEvidenceResponse { evidence?: SourceEvidenceDto, stale, extractedAt?, collectionId? }`. 없으면 `evidence` 없음(200).
  - `POST /api/v1/connections/:cid/objects/:oid/evidence` → 추출 후 같은 응답. 원본 DB 바쁨 503 `BUSY`.
  - 감사 규칙: GET은 조회(기존 read 분류 방식), POST는 새 동작 `evidence.extract`(`AUDIT_ACTIONS`에 추가, 웹 라벨 필수).
  - API 토큰: GET 허용, POST 거부(읽기 전용 토큰은 원본 DB를 부르는 쓰기성 동작 불가).
  - MCP: 이번 이슈에서는 추가하지 않는다(33에서 분류 결과와 함께 검토).
- 로그: 원본 소스·스니펫을 로그에 남기지 않는다.

## 5. 웹

- 객체 상세 "의존성" 탭 아래에 "소스 근거" 영역.
  - 없으면 "소스 근거를 아직 만들지 않았습니다" + [근거 추출] 버튼.
  - 있으면 상태 배지(완료/부분/잘림/소스 없음/미지원/권한 부족/실패), 추출 시각, 오래됨 표시 + [다시 추출].
  - 단위별: 참조 객체(링크, `추정` 배지, 줄 번호), 문장 스니펫(종류·줄), 주석, 동적 SQL 줄 경고.
  - 문구는 "AI"라고 부르지 않는다(근거 자체는 AI가 아님).

## 6. 범위 밖

- AI 전송·분류(33), 캐시·예산(34).
- 수집 때 모든 객체의 근거를 자동으로 만드는 일. 근거는 요청 시(사람 또는 33 워커) 만든다.
- 열 단위 근거.

## 7. 구현 메모·검증 결과

**설계와 다르거나 구체화한 부분**
- 추출기는 `ReferenceResolver` 대신 위치를 알려 주는 `ReferenceScanner`(`createReferenceScanner`)를 받는다. 기존 `createReferenceResolver`는 이 스캐너를 감싸므로 스캐너는 하나다.
- PostgreSQL 함수·프로시저 정의(`pg_get_functiondef`)는 본문이 `$function$…$function$`로 감싸여 있어, 같은 길이의 공백으로 바깥 구분자만 지우고 스캔한다(줄 번호 유지).
- `table`·`sequence`는 원본 DB를 부르지 않고 `no_source`. 어댑터가 소스를 못 주는 그 밖의 종류는 `unsupported`.
- `truncated`와 `partial`이 함께 해당하면 `truncated`가 우선한다. 나눌 수 없는 패키지 본문은 단일 단위 + `partial`.
- 원본 오류 저장: `PERMISSION_DENIED` → `permission_denied`. `TIMEOUT`·`CONNECTION_FAILED`·`AUTHENTICATION_FAILED`·`QUERY_FAILED`·`NOT_FOUND`·`INVALID_ARGUMENT` → `failed` + 코드. `BUSY`·요청 취소는 저장하지 않고 503/오류로 돌려준다.
- 감사: GET은 기록하지 않고(`skip`), POST는 `evidence.extract`(대상 = 객체).
- 수집 이름 색인(스캐너)은 수집별로 메모리에 캐시한다(최대 4개).
- 수집 게시 후 정리는 `jobs/collectionRetention.ts`에서 오래된 수집 정리 다음에 돈다. 각 단계 실패는 서로를 막지 않는다.

**codex 리뷰 반영**
- Oracle `q'!…!'`처럼 짝 괄호가 아닌 구분자의 q-문자열이 일부 남던 문제 → 임의 구분자·미종결을 처리.
- 코드의 비밀 이름 대입에서 따옴표 없는 숫자 값(`v_pwd := 482913`)이 남던 문제 → 숫자 값도 가린다. 따옴표 없는 이름(`password = p_password`)은 식별자라 남긴다(비밀 값이 아님).
- 정리가 최신 수집의 id를 읽는 사이에 저장된 새 근거를 지울 수 있던 경쟁 → 정리 시작 시각 이후 추출된 행은 지우지 않는다(`deleteMissing(..., { extractedBefore })`, 앱 시계 기준).

**검증**
- core 875, server 1505+, web 461 테스트. E2E `18-evidence` 3개(뷰 추출 완료·참조 링크·SELECT 스니펫, 테이블 소스 없음, 읽기 전용 사용자 조회) 포함 전체 115개 통과.
- 정제 패턴·화면 분기 돌연변이 검사로 테스트가 잡는 것을 확인했다.
