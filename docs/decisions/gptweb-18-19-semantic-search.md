# GPTWEB-18/19 임베딩 파이프라인·하이브리드(문자열 + 의미) 검색

- 상태: 구현 중 (브랜치 `feat/gptweb-18-19-semantic-search`)
- 근거: GPTWEB-17 §3(search_documents·embeddings·embedding_models, 모델·차원 혼합 방지, exact scan v1), GPTWEB-20(SearchBackend 포트·SearchService), GPTWEB-9(문자열 검색·색인기), GPTWEB-11(overlay → 검색 반영)
- 사용자 결정(2026-10-22): 임베딩 제공자 = **OpenAI API**(`text-embedding-3-small`, 1536차원). 메타데이터가 OpenAI로 전송된다 → 아래 §1의 opt-in 규칙으로 통제.
- 완료 기준(18): 변경분만 갱신, 삭제·권한 변경 후 검색 노출 방지, 실패 시 문자열 검색 유지, 모델·문서 버전 추적. (19): `CUSTOMER_ID` 같은 식별자 정확 검색 유지, 한국어 업무 질문으로 관련 객체 탐색, 다른 연결·권한 결과 유출 없음, 임베딩 장애 시 문자열 검색으로 대체, 대표 질의 평가셋으로 관련도·재현율·응답시간 측정.

## 1. 전송 범위·승인(외부 전송은 자동으로 시작하지 않는다)

- 서버에 `OPENAI_API_KEY`가 없으면 기능 전체가 꺼진다(`available: false`). 키가 있어도 **연결별로 admin이 켜기 전에는 아무것도 보내지 않는다**(`enabled: false` 기본).
- 켜기(`PUT /connections/:cid/semantic {enabled:true}`, 연결 admin): 웹은 보낼 내용·목적지(`api.openai.com`)·모델을 보여 주고 확인을 받는다. 서버는 승인자·시각을 연결에 기록(`connections.options.semanticSearch = { enabled, approvedBy, approvedAt }`, 비원시 옵션이라 드라이버로 안 감, `PATCH /connections` 옵션 교체 때도 `indexExclusions`처럼 보존).
- 끄기: 즉시 전송 중단 + 그 연결의 벡터 삭제(검색 문서는 유지 — 문자열 검색은 계속).
- **보내는 것**: 객체 이름·스키마 이름·종류·열 이름·수집 주석·팀 설명/메모·태그·관계 라벨(가상 FK 포함). **보내지 않는 것**: 행 데이터, 미리보기, DDL 본문, 접속 정보·비밀번호, 사용자 정보.
- 입력 문자열은 문서별로 정규화(`search_documents.content_hash`와 같은 입력)하고 길이 상한(약 8000 토큰 → 문자 기준 보수적 자르기)을 둔다.

## 2. 임베딩 파이프라인 (GPTWEB-18)

- 포트 `EmbeddingProvider`(core): `id`, `model`, `dimension`, `maxBatch`, `embed(texts, ctx) → number[][]`. 구현 `OpenAiEmbeddingProvider`(apps/server, `fetch`, 타임아웃·AbortSignal, 429/5xx 재시도 지수 백오프, 401 → `AUTHENTICATION_FAILED`로 중단). 테스트는 가짜 HTTP 서버.
- 설정: **`GPTDBA_SEMANTIC_SEARCH=on|off`**(서버 전체 스위치, 기본 `on` — 단 키가 있을 때만 의미가 있음. `off`이거나 키가 없으면 `available:false`, 제공자·워커·벡터 백엔드를 아예 만들지 않아 아무것도 전송되지 않음), `OPENAI_API_KEY`, `GPTDBA_EMBEDDING_MODEL`(기본 `text-embedding-3-small`), `GPTDBA_EMBEDDING_DIMENSION`(기본 1536), `OPENAI_BASE_URL`(기본 `https://api.openai.com/v1`, 프록시·테스트용), `GPTDBA_EMBEDDING_BATCH`(기본 64), `GPTDBA_EMBEDDING_CONCURRENCY`(기본 1), `GPTDBA_EMBEDDING_SWEEP_MS`(기본 300000), `GPTDBA_SEMANTIC_MIN_SIMILARITY`(기본 0.15, §6 평가로 결정).
- 시작 시 활성 모델을 `embedding_models`에 등록(id 예: `openai:text-embedding-3-small@1536`).
- **증분**: 대상 = 활성 연결(enabled) 문서 중 활성 모델 벡터가 없거나 `embeddings.content_hash ≠ search_documents.content_hash`인 것. 같은 hash면 다시 보내지 않는다(중복 방지). 문서가 지워지면 FK cascade로 벡터도 삭제. 모델이 바뀌면 새 model_id로 다시 만들고, 다 만들 때까지 이전 모델 벡터로 계속 검색 가능(검색은 활성 모델만 사용 → 바뀐 직후엔 `partial`).
- 실행: 수집기 인스턴스(활성 lease)에서 도는 워커. 트리거 = 검색 색인 갱신 직후 + overlay 반영 직후 + 주기 스윕. 배치 처리, `status pending → ready/failed`, `attempts`·`error_code` 기록, 실패는 지수 백오프 후 재시도(최대 N회 후 `failed`, 다음 스윕/수동 재시도에서 다시). 한 번에 연결당 하나.
- **전송 직전 재확인**: 제공자 요청 **매 시도 직전**(재시도 포함) DB에서 `enabled && !archived`를 다시 읽는다(`EmbedContext.beforeAttempt`). 다른 인스턴스에서 끄거나 보관하면 진행 중이던 배치는 취소되고, 노출 창은 HTTP 요청 1건으로 제한된다. 질의 임베딩도 같은 게이트와 짧은 총 예산(기본 3초, 재시도 포함)을 쓰며, 초과·거부 시 문자열 검색으로 즉시 대체(`semantic: "failed"`).
- **재시도 상한**: 재시도 가능한 실패는 최대 8회(지수 백오프 30초→1시간) 후 종결 `failed`, 재시도 불가 실패(잘못된 요청·차원 불일치)는 즉시 종결. 종결 문서는 내용 hash가 바뀌거나 admin이 `POST /connections/:cid/semantic/retry`(admin, `SemanticStatusDto` 반환, 꺼져 있으면 409)로 초기화할 때까지 다시 보내지 않는다. 인증 실패는 운영자가 고칠 수 있으므로 종결로 보지 않는다.
- 권한 변경 후 노출 방지: 검색 scope(연결 id)를 후보 생성 SQL에서 적용(§3). 연결 보관·삭제·semantic 끄기 → 벡터 삭제.

## 3. 하이브리드 검색 (GPTWEB-19)

- `PostgresVectorSearchBackend`(capabilities `semantic`): 질의 문자열을 같은 provider·모델로 임베딩(짧은 LRU 캐시), GPTWEB-17 §3.1 쿼리 그대로 — `connection_id = any(scope)`, `model_id = 활성`, `status = 'ready'`, `content_hash` 일치, kind·schema 필터를 **후보 생성 WHERE**에서 적용. v1은 인덱스 없는 exact scan(§3.2 측정 후 결정). 거리 상한(유사도 하한)으로 무관한 결과를 자른다.
- 결합: `SearchService`를 **RRF**(reciprocal rank fusion, k=60)로 바꾼다. 단 **exact 일치는 항상 맨 앞**(식별자 정확 검색 유지), 나머지(partial + semantic)는 RRF 점수로 정렬, 같은 객체는 이유를 합친다. 점수는 (0,1]로 정규화해 응답.
- 장애: provider 실패·타임아웃 → semantic만 빠지고 `degraded`에 기록, 응답 `semantic: "failed"`. 연결이 off면 `"off"`, 대기 중 문서가 있으면 `"partial"`.
- **요청별 토글**: `GET /connections/:cid/search?...&semantic=0|1`(기본 1). `0`이면 문자열 모드만 실행하고 질의를 임베딩하지 않으며(제공자 호출 0) 응답은 `semantic: "off"`. 그 외 값은 422.
- 질의 문자열도 외부로 나가므로 연결이 off이면 임베딩하지 않는다(벡터 백엔드가 범위 안에 켜진 연결이 하나도 없으면 호출 전에 빈 결과).
- 결합 세부: exact 객체는 항상 맨 앞(점수 (0.5,1]); 나머지는 partial 목록·semantic 목록 각각의 순위(exact 제외)로 RRF(k=60) 합산 → 점수 (0,0.5]; 동점은 문자열 우선 → 백엔드 점수 → id.
- 응답 `SearchResponseDto.semantic`, 이유 `{ mode: "semantic", detail: "의미가 비슷함 (0.83)" }`.

## 4. 웹

- 연결 설정에 **"의미 검색" 탭**(admin): 사용 가능 여부, 켜기/끄기(보낼 내용·목적지·모델 안내 + 확인 대화상자), 승인자·시각, 진행 현황(문서·완료·대기·실패·오래됨), 마지막 오류.
- 검색 화면: `semantic` 상태 표시(준비 중 n% / 장애로 문자열 결과만 / 꺼짐 — 꺼짐은 조용히, admin에게만 설정 링크), 의미 일치 배지("관련 항목").
- 문구: "의미 검색"(GPTWEB-9 원칙대로 "AI 검색"이라 부르지 않음).

## 5. 평가

- `apps/server/scripts/semanticEval.ts` + `docs/eval/semantic-queries.json`: 테스트 PostgreSQL(`pos_scm`, 읽기 전용)·MariaDB(`TEST_GPTDBA`)에 대한 대표 질의 20~30개(한국어 업무 질문 + 식별자 + 축약어)와 기대 객체. 지표: recall@5/10, MRR, p50/p95 지연, 문자열만 vs 하이브리드 비교. 실제 키가 있을 때 실행해 결과를 이 문서 §6에 기록.

## 6. 평가 결과 (2026-10-22, `text-embedding-3-small`, 테스트 PostgreSQL `pos_scm` 30개 객체, 질의 28개)

| 유사도 하한 | 방식 | recall@5 | recall@10 | MRR | p50 | p95 |
|---|---|---|---|---|---|---|
| — | 문자열만 | 0.250 | 0.268 | 0.262 | 17ms | 35ms |
| 0.25 | 하이브리드 | 0.577 | 0.661 | 0.589 | 255ms | 400ms |
| 0.20 | 하이브리드 | 0.744 | 0.911 | 0.666 | 212ms | 292ms |
| **0.15** | 하이브리드 | **0.798** | **0.964** | **0.690** | 230ms | 330ms |

- 한국어 업무 질문(19개): 문자열만 recall@10 0 → 하이브리드(0.15) 0.947. 식별자(5개)는 하이브리드에서도 1.0(정확 일치 우선 유지). 축약어(4개)는 차이 없음(0.75).
- 하한 0.25에서는 8개 질의가 전혀 못 찾았다(한국어 질문 ↔ 영어 메타데이터 유사도가 낮게 나옴). 0.15에서는 0개. → 기본값 0.15.
- 지연 증가(약 +200ms)는 질의 임베딩 1회 왕복이 대부분. 질의 캐시(256개)로 같은 질의는 줄어든다. 예산 3초를 넘으면 문자열 결과만.
- 한계: 객체 30개라 top-10이 전체의 1/3 — recall이 부풀려진다. 큰 스키마(MariaDB `TEST_GPTDBA` 93개 이상, 실제 운영 DB)에서 정밀도(무관한 결과 비율)와 함께 다시 잰다. 정밀도 지표는 아직 평가 스크립트에 없다.

## 7. 테스트 전용 가짜 제공자와 E2E (GPTWEB-12)

- `GPTDBA_EMBEDDING_PROVIDER=fake`(+`GPTDBA_EMBEDDING_DIMENSION`, `GPTDBA_FAKE_EMBEDDING_CONCEPTS`)은 브라우저 E2E용 결정적 제공자다. `NODE_ENV=production`이면 서버가 시작을 거부한다. 켜져 있어도 연결별 admin 옵트인 규칙은 그대로다. 자세한 사용법은 `docs/e2e.md`.
- 임베딩 워커는 제공자가 선언 차원과 다른 길이·개수의 벡터를 돌려주면 저장하지 않고 `DIMENSION_MISMATCH`로 종결 실패 처리한다(이전에는 테이블 CHECK가 거부하는데 문서가 `pending`으로 남아 매 스윕마다 재전송됐다). 테스트: `embeddingWorker.test.ts`.
- 실제 OpenAI 평가(관련도·재현율·지연)는 `npm run eval:semantic -w @gptdba/server` 그대로이며 E2E에서는 돌리지 않는다. 결과는 위 §6.
