# GPTWEB-16 기존 ERD UX 문제 분석

기준: main `d84d090`. 코드 분석 기반이며 VS Code GUI 수동 재현은 아직 하지 않았다. 경로는 저장소 루트 기준.

## 요약
- **(a) 단일 캔버스 제약 — 없음.** `openErdPanel`이 매번 `createWebviewPanel`로 새 패널을 만든다(`src/extension.ts:1632`). 대신 한 패널에는 "중심 테이블 1개 + hop" 또는 "스키마/태그 전체"만 들어가고, 임의의 테이블 여러 개를 모은 다이어그램을 만들 수 없다. "ERD가 하나만 나온다"는 체감의 가장 유력한 원인.
- **(b) 선택 테이블 누락 — 확인.** 다중 선택 진입점이 없다. 입구는 중심 1개, 스키마 전체, 태그 필터뿐.
- **(c) FK 없는 테이블 누락 — 진입점별로 다름.** 중심 테이블 ERD는 FK가 없으면 노드 1개. 스키마 ERD는 포함. 태그 ERD는 수동 확인 필요.
- **(d) 화면 교체·상태 유실 — 확인.** 스키마 ERD에서 hop/Note/Metadata/Relation을 누르면 전체 그래프가 `nodes[0]` 기준 이웃 그래프로 바뀐다. 상세 패널 ERD 탭은 재렌더 시 첫 탭으로 돌아간다.
- **회귀 후보:** React Flow ERD에 노드 클릭 이동(`navigateToTable`)이 없다. 호스트 핸들러와 설계 문서 요건은 남아 있다.
- 결론: 원인은 복합. 구조적으로 "다이어그램"이라는 일급 개념이 없다(a/b). 구현 버그는 (d)와 클릭 이동 누락. 웹에서는 렌더링 일부만 재사용하고 상태 모델은 새로 설계한다.

## 문제별 판정

### (a) 단일 캔버스 — NOT PRESENT (합성 불가)
- `extension.ts:1632` 매번 새 패널(`ViewColumn.One`, `retainContextWhenHidden`). 싱글턴 없음. 상세도 테이블마다 새 패널(`:1120`).
- 같은 테이블을 다시 열면 중복 패널이 생기고 기존 패널로 이동하지 않는다. 구분은 제목(`GPTDBA ERD: ${tableId}`, `:1513`)뿐.
- 진입점: `gptdba.openErdAroundTable`(id 직접 입력, `package.json:286`, `extension.ts:404`), `gptdba.openErdFromTablesGroup`(그룹·태그 인라인 버튼, `package.json:133,138`, `extension.ts:421`), 상세 ERD 탭(`tableDetailsWebview.ts:686,754`, `extension.ts:1433`). 트리의 개별 테이블에는 ERD 메뉴가 없다.

### (b) 선택 테이블 누락 — CONFIRMED
- 입구 3종(`extension.ts:1512`, `1556`, `1577-1590`)만 존재.
- 이웃 탐색은 FK BFS(`src/store/snapshotMetadataStore.ts:233-272`). 연결 안 된 테이블은 어떤 hop에도 들어오지 않는다.
- "다이어그램에 테이블 추가" 기능 없음. `ErdApp.tsx` 액션은 `changeDepth/addTableNote/editTableMetadata/addSemanticRelation`뿐(`src/webviews/erd/ErdApp.tsx:54-62`).

### (c) FK 없는 테이블 누락
- 중심 테이블 ERD(CONFIRMED): FK가 없으면 노드 1개(`snapshotMetadataStore.ts:233-272`).
- 스키마 ERD(NOT PRESENT): 모든 관계형 객체 포함(`:273-288`). `centerTableId`는 임의의 `nodes[0]`(`:284`).
- 태그 ERD(UNCLEAR): 태그 노드만 남기고 양끝이 태그된 간선만 유지(`extension.ts:1584`, `1604-1611`). ELK 배치 결과는 수동 확인 필요.
- 오해 소지(확인): 스키마에 명시 FK가 하나라도 있으면 이름 규칙 추론 FK를 아예 쓰지 않는다(`snapshotMetadataStore.ts:286`). FK를 일부만 선언한 레거시 DB에서는 나머지 관계가 전부 안 보인다.

### (d) 화면 교체·상태 유실 — CONFIRMED
1. 메시지 처리 후 항상 `erdService.aroundTable(message.tableId, depth)`로 html 전체 교체(`extension.ts:1665-1698`). 스키마 ERD의 `tableId` 기본값이 `nodes[0]`(`ErdApp.tsx:32`)이라 전체 보기가 이웃 그래프로 바뀌고 제목도 바뀐다(`:1696`). 태그 ERD는 `toolbarMode:"tag"`가 교체 후에도 남는다(`:1700`).
2. html 교체로 React 재마운트 → `hideInactiveTables`, 노드 확장(`ErdTableNode.tsx:10`), 줌/팬 초기화. `getState/setState` 미사용.
3. 상세 패널: hop/메타데이터 변경 시 html 재작성(`extension.ts:1129-1136`, `1193-1198`), 탭 상태(`tableDetailsWebview.ts:910`) 미보존. 상세 ERD의 위치 저장은 무시(`extension.ts:1188`).
4. 노드 클릭 이동 누락: `ReactFlow`에 `onNodeClick` 없음. `navigateToTable` 전송 코드(`erdWebview.ts:486`)는 첫 `return`(`:71`) 뒤의 도달 불가 레거시 SVG 템플릿에만 있다. 호스트 분기(`extension.ts:1688`)와 설계 문서(`docs/superpowers/specs/2026-06-22-react-flow-erd-design.md` Compatibility)는 남아 있다.
5. 위치 저장 키 불안정: 키가 `profileId:depth:title:정렬된 nodeIds`(`src/core/erdNodePositions.ts:11-15`). 노드 구성이나 depth가 바뀌면 무효. 재렌더 시 `displayTitle`이 빠져(`extension.ts:1697`) 최초 키와 달라진다. 저장소는 `globalState`(`:1666-1667`).

## 기타 UX 문제
- 성능: hop마다 FK 전체 순회 + 스냅샷 전체 로드(`snapshotMetadataStore.ts:234,252-262`). 스키마 ERD 노드 상한 없음, ELK를 메인 스레드에서 실행(`erdElkLayout.ts:20-49`). 상세는 ERD 탭을 안 봐도 매 렌더 그래프 조회(`extension.ts:1433-1437`).
- 2-hop 폭발: 방향 제한 없는 양방향 BFS라 허브 테이블 2-hop은 거의 스키마 전체. 상한·경고 없음.
- 추론 FK 노이즈: `_id`/`Id` 접미어 규칙만(`snapshotMetadataStore.ts:342-400`). 추론 간선 표시·토글 없음.
- 간선 id 충돌 가능: `edge:${source}->${target}:${label}`(`src/webviews/erd/erdFlowModel.ts:58`).
- 레이아웃 고정 파라미터, 컬럼 26개 초과 시 확장 높이 미반영 가능(`erdPresentationModel.ts:361`, `ErdTableNode.tsx:10,52`) — 수동 확인 필요.
- 죽은 코드: `erdWebview.ts:88` 이후 레거시 SVG 약 1000줄.
- Semantic Relation 추가가 입력창 3~4번으로 무겁다. 검색·하이라이트·미니맵 없음.

## 재현 시나리오
사전조건: `orders → customers`, `order_items → orders/products` FK가 있고, FK 없는 `audit_log`, `settings`가 있는 스키마를 인덱싱한 프로필.

| # | 절차 | 실제 | 기대 |
|---|---|---|---|
| S1 (c) | `Open ERD Around Table` → `table:audit_log` | 노드 1개, 관계 0 | 다른 테이블 추가 가능, 연결 없음 표시 |
| S2 (b) | `orders`, `products`, `audit_log`를 한 ERD로 | 다중 선택 불가, `audit_log`는 어디에도 없음 | 선택한 3개 모두 표시 |
| S3 (d) | Tables 그룹 ERD 버튼 → `1-hop` | 임의 첫 테이블 기준 1-hop으로 교체, 제목 변경 | 전체 보기 유지 |
| S4 (d) | 스키마 ERD에서 드래그·줌 → `Note` | 화면 교체, 줌·팬·확장 초기화 | 해당 노드만 갱신 |
| S5 (d) | 중심 ERD에서 이웃 박스 클릭 | 반응 없음 | 선택 또는 이동/추가 |
| S6 (d) | 상세 → ERD 탭 → `2-hop` | 첫 탭으로 복귀(예상) | ERD 탭 유지 |
| S7 (d) | 노드 이동 → `2-hop` → `1-hop` | 위치 사라짐(예상) | 다이어그램 단위 유지 |
| S8 | 테이블 300개 이상 스키마 ERD | 지연·과밀(예상) | 상한 경고, 점진 추가 |
| S9 (c) | FK 없는 20개 테이블에 같은 태그 → 태그 ERD | 확인 필요 | 20개 모두 보기 좋게 배치 |

## 재사용/수정/재작성 판단
| 컴포넌트 | 판단 | 이유 |
|---|---|---|
| React Flow 앱 (`ErdApp.tsx`, `ErdTableNode.tsx`) | 수정 후 재사용 | 렌더링은 유효. postMessage 결합 제거, 클릭·선택·다중 노드·상태 보존 추가 |
| `erdFlowModel.ts` | 수정 후 재사용 | 순수 매핑. 간선 id 충돌 수정 |
| ELK 레이아웃 | 수정 후 재사용 | 웹 워커, 연결 요소별 패킹, 저장 좌표 고정 증분 레이아웃 |
| `erdPresentationModel.ts` | 부분 재작성 | SVG 시절 좌표·HTML 결합 多. 카드 데이터 조립부만 추출 |
| 레거시 SVG 템플릿 (`erdWebview.ts:88~`) | 폐기 | 도달 불가 |
| 스토어 그래프 쿼리 | 재작성 | 입력을 "객체 id 집합 + 옵션"으로, 서버 DB 인덱스, 방향·노드 상한, 명시+추론 FK 병합 |
| 노드 위치 영속화 | 재작성 | 다이어그램 id별 JSONB |
| VS Code 패널 배선 (`extension.ts:1501-1700`) | 폐기/재작성 | html 전체 교체·globalState 키 방식 부적합 |
| 상세의 ERD 탭 결합 | 재작성 | 탭 상태·로딩을 독립 컴포넌트로 |

## 웹 ERD 상태 모델 (초안)
```
diagram {
  id, profileId, name,
  objectIds: string[]           // 사용자가 고른 schema object id
  includeDisconnected: boolean
  expand: { depth: 0|1|2, direction: both|in|out, maxNodes }
  edgeSources: { explicit, inferred, semantic }
  layout: JSONB { positions: {objectId:{x,y}}, viewport:{x,y,zoom}, expanded:{objectId:bool} }
  ownerId, visibility: private|shared, createdAt, updatedAt
}
```
- 노드·간선은 저장하지 않고 `objectIds + expand`로 서버가 계산 → 재인덱싱 후에도 선택 유지.
- `layout`은 변경분만 저장, 새 노드만 자동 배치(기존 좌표 고정).
- 모든 쿼리는 `profileId`로 한정, 프로필 간 이동 불가.

화면 흐름:
1. 프로필 → 다이어그램 목록(내 것/공유), 새로 만들기·복제·삭제.
2. 여러 다이어그램을 탭으로 동시 오픈, 탭별 줌·선택·레이아웃 유지(디바운스 저장).
3. 좌측 스키마 트리·검색에서 다중 선택 → 다이어그램에 추가. 노드에서 제거·이웃 펼치기·연결 없음 표시 토글.
4. 클릭 = 선택 + 상세 사이드패널(교체 아님), 더블클릭 = 이웃 추가.
5. 노드 상한(예: 80) 초과 시 경고, 컬럼 접힘 모드.
6. Note·Metadata·Relation 편집은 캔버스를 다시 그리지 않고 해당 노드만 갱신.
7. 기존 진입점 흡수: 스키마 ERD = 스키마 전체 객체 다이어그램, 태그 ERD = 태그로 채운 다이어그램, 주변 ERD = 단일 객체 + depth 1.

## 수동 확인 필요
1. 태그 ERD에서 FK 없는 테이블 다수 배치(S9).
2. 이전 SVG 릴리스에서 노드 클릭 이동이 동작했는지(S5) — React 전환 커밋과 대조.
3. 상세 패널 hop 변경 후 ERD 탭 유지 여부(S6).
4. 컬럼 26개 초과 노드 확장 시 겹침.
5. 300개 이상 테이블 스키마 ERD 성능(S8).
6. 피드백의 "ERD가 하나만 나온다"가 S1/S2/S3 중 무엇인지 사용자 확인.
