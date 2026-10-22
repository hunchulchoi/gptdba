# GPTWEB-10 ERD 재설계: 다중 다이어그램·선택 범위·상태 격리

- 상태: 구현됨 (브랜치 `feat/gptweb-10-multi-erd`)
- 근거: GPTWEB-16 분석(`docs/analysis/gptweb-16-erd-ux.md`: 다이어그램 일급 개념 부재, 화면 교체·상태 유실, FK 없는 테이블 누락, 클릭 이동 누락), ADR GPTWEB-5 §6, GPTWEB-17(`diagrams` 테이블·`DiagramRepository`), GPTWEB-8/9(웹 셸·탭·검색)
- 완료 기준(이슈): 서로 다른 ERD를 탭으로 동시에 열고 전환 / 뷰별 노드 집합·중심·깊이·위치·줌·선택 독립 / 선택한 여러 테이블과 비연결 테이블 누락 없음 / 단일 객체 주변 1·2-hop과 선택 객체 집합 뷰 구분 / 연결 전환 시 다른 DB 상태 혼입 없음 / 실제 FK·가상 FK 구분 / 공유 URL·저장 범위 명시 / "덮어써져 하나만 남는" 회귀 검증

## 1. 개념

| 뷰 | URL | 저장 | 설명 |
|---|---|---|---|
| **주변 ERD**(임시) | `/c/:cid/erd?around=<oid>&depth=1` | 안 함(URL이 전부) | 객체 하나 + FK 1/2-hop. 객체 상세의 "ERD" 버튼. "다이어그램으로 저장" 가능 |
| **다이어그램**(저장) | `/c/:cid/d/:did` | `diagrams` 행 | 사용자가 고른 객체 집합 + expand 옵션 + 레이아웃. 비공개/공유 |
| 다이어그램 목록 | `/c/:cid/d` | — | 내 것 / 공유, 새로 만들기·복제·삭제 |

- 노드·간선은 저장하지 않는다. 서버가 `objectIds + expand`로 계산한다(재수집 후에도 선택 유지, 없어진 객체는 `missingObjectIds`로 알림).
- 위치는 object id 키(`layout.positions`). 새 노드만 자동 배치하고 기존 좌표는 고정한다.

## 2. 서버

### 2.1 그래프 계산 (`GraphQueryDto` → `GraphResponseDto`, `packages/core/src/api/contracts.ts`)
- 시드 = `objectIds` 중 현재 수집에 있는 관계형 객체(table/view). 없는 id → `missingObjectIds`.
- expand: 시드에서 FK(+ 요청 시 overlay 관계) 간선을 따라 `expandDepth` hop, `expandDirection`(out = 시드가 참조하는 쪽, in = 시드를 참조하는 쪽). BFS, 시드 먼저 채우고 `maxNodes`에 닿으면 멈추고 `truncated: true`.
- `includeDisconnected=false`면 다른 노드와 간선이 하나도 없는 **확장 노드**만 뺀다(시드는 항상 유지 — "선택한 테이블 누락 금지").
- 간선: 그려진 노드 쌍 사이의 것만. `edgeSources`의 `explicit` → 수집 FK(`kind: "fk"`), `semantic` → overlay 관계(`relationType` `virtual_fk` → `"virtual_fk"`, `semantic` → `"semantic"`). `inferred`는 이번 범위에서 계산하지 않는다(요청돼도 무시, 응답에 없음). 간선 id는 FK id / relation id(라벨로 만들지 않는다 — GPTWEB-16의 id 충돌).
- 열: 노드마다 열 목록 + PK/FK 표시(노드 카드용).
- ERD 대상은 관계형 kind(table/view)뿐이다. 루틴·트리거·시퀀스·패키지 id가 오면 422로 막지 않고 `missingObjectIds`에 넣는다(단순화, 웹은 "ERD에 표시할 수 없는 객체"로 안내).
- 상한: `objectIds` ≤ 500, `maxNodes` 1..500. 한 번의 읽기 트랜잭션/스냅샷(`collection` 고정)으로 계산한다.

### 2.2 API (`/api/v1`, 라우트 `config.access` + 서비스 재검사, 낯선 사용자 404)

| 메서드·경로 | 권한 | 설명 |
|---|---|---|
| `POST /connections/:cid/graph` | read | 임시 그래프. 본문 `GraphQueryDto`(+`?collection=`). 저장 안 함 |
| `GET /connections/:cid/diagrams?scope=own\|shared\|all` | read | `DiagramListResponse` |
| `POST /connections/:cid/diagrams` | read(비공개) / edit(`visibility: shared`) | 생성 → 201 `DiagramDto` |
| `GET /connections/:cid/diagrams/:did` | read + (소유자 또는 공유) | `DiagramDto`. 남의 비공개는 404 |
| `PUT /connections/:cid/diagrams/:did` | 소유자(공유로 바꾸려면 edit) | `{ patch: Partial<DiagramDefinition>, expectedVersion }` → 409 `VERSION_CONFLICT` |
| `PATCH /connections/:cid/diagrams/:did/layout` | 소유자 | `LayoutPatch`(노드별 병합, 버전 없음) |
| `DELETE /connections/:cid/diagrams/:did` | 소유자 | 204 |
| `GET /connections/:cid/diagrams/:did/graph?collection=` | 보기 권한 | 저장된 정의로 계산한 `GraphResponseDto` |

- 비소유자가 공유 다이어그램을 보며 옮긴 위치·줌은 서버에 저장하지 않는다(웹이 세션 저장소에만 둠). "복제"로 자기 것을 만들 수 있다.
- 연결 읽기 권한을 잃으면 그 연결의 다이어그램 전부 404(소유자 포함).

## 3. 웹

### 3.1 화면
- 각 ERD 뷰는 셸 탭 하나(GPTWEB-8 탭 모델: `path` = `/c/:cid/d/:did` 또는 `/c/:cid/erd?around=...`). 여러 탭을 열어 오가도 **탭마다 상태가 독립**: React Flow 인스턴스를 탭(경로)별로 키잉하고, 뷰포트·선택은 탭 상태(세션 저장소, 경로 키)로 보존한다. 탭 전환이 다른 탭의 그래프를 덮어쓰지 않는다.
- 진입점: 객체 상세 "ERD"(주변 ERD), 스키마 화면·트리에서 객체 다중 선택 → "새 다이어그램"/"다이어그램에 추가", 다이어그램 안의 객체 검색(검색 API)으로 추가, 다이어그램 목록.
- 캔버스: React Flow + ELK. 노드 카드 = 이름·스키마·열(PK/FK 표시, 많으면 접힘), 시드가 아닌 노드는 옅게. 간선 스타일: FK 실선, 가상 FK 파선, semantic 점선 + 범례·종류별 토글. 클릭 = 선택 + 우측 패널(객체 요약, "상세 열기" 링크) — **화면 교체 없음**. 더블클릭 = 이웃 추가(다이어그램이면 정의 갱신, 주변 ERD면 URL depth/객체 변경 없이 "다이어그램으로 저장" 유도). 노드 제거(정의에서 빼기). 툴바: depth 0/1/2, 방향, 비연결 표시, 다시 배치, 화면 맞춤.
- 저장: 소유자의 노드 이동·뷰포트·펼침은 디바운스(1초) `PATCH layout`. 정의 변경은 `PUT`(버전 충돌 시 안내 + 다시 불러오기). 비소유자·주변 ERD는 세션 저장소만.
- 경고: `truncated`면 "노드 상한(N)에 닿았습니다", `missingObjectIds`가 있으면 "이 수집에 없는 객체 n개"(목록 + 정의에서 빼기 버튼).
- 연결 격리: 쿼리 키·탭·세션 저장소 키에 `cid` 포함, 다른 연결의 object id를 그래프 요청에 섞지 않는다.

### 3.2 레이아웃
- ELK(`elkjs`) `layered`. 위치가 있는 노드는 고정하고, 새 노드만 따로 배치한 묶음을 고정 노드 영역 오른쪽(연결된 고정 노드 높이)에 놓은 뒤 겹치는 노드를 아래로 민다(`layoutWithFixed`, 순수 함수·단위 테스트). "다시 배치"는 전체를 새로 배치한다. 노드 80 기본 상한이라 메인 스레드로 시작하고, 느리면 워커로 옮긴다(후속).
- 기존 확장 코드(`src/webviews/erd/*`)는 참고만 하고 `apps/web`에 새로 쓴다(postMessage 결합 제거, 클릭·선택·상태 보존 추가).

## 4. 검증
- 서버: 그래프 계산 단위 테스트(시드 유지·비연결·방향·depth·상한·간선 종류·간선 id 유일·missing), 다이어그램 API 권한(낯선 사용자 404, 남의 비공개 404, 비소유자 수정 404/403, 공유 전환 edit 필요), 버전 충돌 409, 레이아웃 병합, PG 통합.
- 웹: 탭 두 개(서로 다른 다이어그램 + 주변 ERD)를 오가도 각 노드 집합·뷰포트·선택 유지(회귀: "하나만 남음"), 클릭이 화면을 바꾸지 않음, FK/가상 FK 스타일 구분, 연결 전환 격리, 디바운스 저장, 버전 충돌 안내.
- 실서버 + headless Chrome으로 다중 탭 전환 회귀 확인(자동 E2E 묶음은 GPTWEB-12).

## 5. 구현 메모

- 그래프 계산은 core `buildErdGraph`(순수, `ErdGraphSource` 위). 서버는 연결 메타데이터를 **한 스냅샷**(`ConnectionMetadataReader.readSnapshot`, PG는 REPEATABLE READ 읽기 전용 트랜잭션)에서 읽는다. overlay 관계는 스냅샷 **밖에서 먼저** 읽는다(같은 풀에서 두 번째 연결을 잡아 교착하지 않도록).
- `ConnectionMetadataReader.getRelationalObjects(ids)` 추가(일괄 조회, 노드당 왕복 없음).
- 시드는 `maxNodes`를 넘어도 모두 유지. `maxNodes`는 확장만 제한하고, 이웃을 버렸을 때만 `truncated`.
- 비소유자의 쓰기(PUT·layout·DELETE)는 공유 다이어그램이어도 404(쓰기 탐색 방지). 공유로 바꾸기는 edit 필요. 읽기 권한 확인 → 가시성·소유 → edit 순.
- 웹: ERD 화면은 탭 경로로 키잉, 세션 상태 `gptdba.erd.<userId>.<tabPath>`(사용자별 최대 50개, 탭 닫기·밀려남·삭제 시 정리). 주변 ERD의 depth·방향·비연결은 URL(`depth`, `dir`, `disc`).
- 저장 직렬화: 레이아웃 PATCH는 다이어그램별 큐(진행 중 변경은 병합 후 이어서 전송, 화면을 떠나도 유지). 정의 PUT도 다이어그램별 직렬, 실행 시점의 최신 정의·버전으로 `objectIds`를 계산하고, 읽기 응답이 캐시보다 낮은 버전이면 버린다(자기 409 방지).

## 6. 검증 결과

- 테스트: adapters 193, core 312, server 495(스테이지 PG, 풀 1개 교착·스냅샷·권한 매트릭스 포함), web 189, 동결 확장 254.
- 실서버 + headless Chrome: 주변 ERD → 스키마 다중 선택으로 다이어그램 생성(FK 없는 테이블 3개 모두 표시) → 탭 A↔B 전환 시 각 노드 집합 유지 → 노드 클릭은 패널만(URL 그대로) → 드래그 위치가 새로고침 후 유지 → 깊이 1로 이웃 추가 시 기존 노드와 겹치지 않음.
- codex 교차 리뷰 2회 + 실화면 점검: 리뷰 9건(레이아웃 저장 경합, 정의 수정 경합·버전 역행, 주변 ERD 상태, 세션 위치 보존, 세션 증가, 스냅샷, 풀 교착) + 화면 2건(새 노드 겹침, 칩 대비) 수정.
