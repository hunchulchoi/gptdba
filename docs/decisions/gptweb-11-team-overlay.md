# GPTWEB-11 팀 공용 설명·태그·즐겨찾기·가상 FK 관리

- 상태: 구현됨 (브랜치 `feat/gptweb-11-team-overlay`)
- 근거: ADR GPTWEB-5 §4(overlay 분리·보존), GPTWEB-17 phase 2(`OverlayRepository`·`FavoriteRepository`·이력·낙관적 락), GPTWEB-6(권한 단계), GPTWEB-9(검색 색인), GPTWEB-10(ERD 간선 종류)
- 완료 기준: 재수집 후 편집 정보 유지, 동시 수정 충돌 감지, 잘못된 객체 관계 차단, ERD에서 가상 FK 확인
- 범위 밖: AI 추천 태그의 추천/확정/수정/거절 상태(GPTWEB-32~34 — 지금 태그는 모두 사람이 확정한 태그다)

## 1. 범위와 권한

| 데이터 | 범위 | 읽기 | 쓰기 |
|---|---|---|---|
| 객체 설명·메모·태그·사용 상태 | 팀 공용(연결 단위) | read | **edit** |
| 열 설명·메모·개인정보·암호화 표시 | 팀 공용 | read | **edit** |
| 가상 FK·의미 관계 | 팀 공용 | read | **edit** |
| 변경 이력 | 팀 공용 | read | — (추가 전용) |
| 즐겨찾기 | **개인**(사용자×연결) | 본인 | 본인(read 이상) |

- overlay는 수집 데이터와 분리돼 (연결, 객체/열 id)로 저장된다. 재수집·보존 정리가 지우지 않는다(GPTWEB-17). 사라진 객체의 overlay는 남고, 같은 id가 돌아오면 다시 붙는다.
- 모든 쓰기는 `expectedVersion`(만들 때 `null`). 다르면 409 `VERSION_CONFLICT` + 현재 값을 응답에 담는다(`{ code, message, current }`) — 웹이 비교 화면을 보여 줄 수 있게.
- 쓰기마다 이력 1건(같은 트랜잭션, `actor = { source: "user", userId }`).

## 2. 서버 API (`/api/v1/connections/:cid`, 라우트 `config.access` + 서비스 재검사, 낯선 사용자 404)

| 메서드·경로 | 권한 | 설명 |
|---|---|---|
| `PUT /overlays/objects/:oid` | edit | `ObjectOverlayWriteDto` → `{ overlay: ObjectOverlayDto }` |
| `DELETE /overlays/objects/:oid?expectedVersion=` | edit | 204 |
| `PUT /overlays/columns/:colId` | edit | `ColumnOverlayWriteDto` → `{ overlay: ColumnOverlayDto }` |
| `DELETE /overlays/columns/:colId?expectedVersion=` | edit | 204 |
| `GET /overlays/relations?objectId=` | read | `RelationsResponse`(객체가 출발·도착인 관계, 없으면 전체) |
| `POST /overlays/relations` | edit | `RelationWriteDto` → 201 `RelationDto` |
| `PUT /overlays/relations/:rid` | edit | `RelationWriteDto` + `expectedVersion`(전체 교체: 생략한 note는 지워짐, 끝점·종류는 바꿀 수 없어 422) |
| `DELETE /overlays/relations/:rid?expectedVersion=` | edit | 204 |
| `GET /overlays/history?targetType=&targetKey=&limit=&before=` 또는 `?objectId=`(객체·그 열 overlay·그 객체가 끝점인 관계의 이력을 삭제된 것까지 한 목록으로; 둘은 함께 쓸 수 없음) | read | `HistoryResponse`(최신순, actor 표시 이름) |
| `GET /overlays/tags` | read | `TagsResponse`(태그별 객체 수, 자동완성·태그 목록) |
| `GET /overlays/objects?tag=` | read | `TaggedObjectsResponse` |
| `GET /favorites` · `PUT /favorites/:oid` · `DELETE /favorites/:oid` | read(본인) | `FavoritesResponse` / 204 |

### 2.1 검증(쓰기 전, **최신 게시본** 기준) — "잘못된 객체 관계 차단"
- 객체 overlay: 객체가 최신 게시본에 있어야 생성 가능(없으면 404 `NOT_FOUND`). 이미 있는 overlay의 수정·삭제는 객체가 사라져도 허용(정리 가능해야 함).
- 열 overlay: `objectId`가 관계형 객체이고 그 열을 가져야 한다(422 `INVALID_ARGUMENT`).
- 관계: 양 끝 테이블이 최신 게시본의 관계형 객체, 열을 주면 각 테이블의 열이어야 함, `virtual_fk`는 양쪽 열을 모두 요구(열 수 1:1), 같은 열→같은 열 자기참조 금지, **같은 (출발 열, 도착 열) 가상 FK 중복 금지**, 이미 수집된 실제 FK와 같은 열 쌍이면 422("이미 실제 FK가 있습니다"). 라벨 1..200자, 메모 ≤ 4000자. 태그: trim, 1..50자, 최대 30개, 중복 제거(대소문자 무시), 쉼표 금지.
- 수집 쪽 비교는 최신 게시본 하나로 한다(GPTWEB-10의 `readSnapshot` 재사용).

- **알려진 한계(수용)**: 검증(최신 게시본 읽기)과 쓰기 사이에 새 수집이 게시될 수 있다. overlay는 사라진 객체·열을 가리켜도 되는 것이 원칙이고(재수집 후 같은 id가 돌아오면 다시 붙음) 결과는 "쓰기 직후 열이 삭제된 경우"와 같으므로 이 틈은 막지 않는다.
- 가상 FK의 (출발 객체·열, 도착 객체·열) 유일성은 연결 단위 advisory lock 아래에서 저장소가 다시 확인한다(동시 생성 시 하나만 201, 나머지 422). 관계 수정은 라벨·메모만 바꾸므로 끝점 유일성에 영향이 없다.

### 2.2 검색 색인 반영
- 쓰기 응답은 해당 객체 문서 갱신을 `GPTDBA_SEARCH_REFRESH_WAIT_MS`(기본 2000)까지 기다린 뒤 돌려준다(시간 초과·실패여도 성공 응답). 갱신은 색인이 같은 수집본을 가리킬 때만 쓰며(다른 인스턴스의 더 새 전체 색인을 덮어쓰지 않음, 연결 단위 advisory lock), 실패분은 정기 재조정이 "overlay 수정 시각 ≥ 문서 시각"인 객체를 다시 갱신해 고친다(overlay 삭제는 비교할 시각이 없어 제외).
- 객체 overlay(설명·메모·태그) 쓰기 후 해당 객체의 검색 문서를 갱신한다(`SearchIndexer`에 객체 단위 갱신 추가, 실패는 로그만 — 다음 재조정 스윕이 맞춘다). 열 overlay 설명도 문서의 본문에 넣는다(GPTWEB-9에서 빠졌던 부분).

## 3. 웹

- **객체 상세 개요**: edit 이상이면 설명·메모·태그(칩 + 기존 태그 자동완성)·사용 상태를 그 자리에서 편집(저장/취소). 수집 주석과 팀 설명을 나란히 보여 주고 "팀 설명이 우선 표시됨"을 밝힌다. read 사용자는 보기만.
- **열 탭**: 행별 팀 설명·메모·개인정보·암호화 편집(행 단위 저장). 개인정보·암호화는 배지로 표시.
- **키 탭**: 실제 FK 아래 "가상 FK·관계" 목록(종류 배지, 라벨, 열 매핑, 수정·삭제). 추가 폼: 종류, 대상 테이블(객체 검색), 출발/도착 열 선택, 라벨·메모. 서버 422 메시지를 필드 옆에 표시.
- **이력 탭**(모든 kind): 객체·그 열·관계의 변경 이력(누가·언제·무엇: before→after 요약).
- **충돌**: 409면 "다른 사람이 먼저 수정했습니다" + 내 입력과 현재 값을 보여 주고 [현재 값 불러오기] / [내 값으로 다시 저장(현재 버전 기준)] 선택.
- **즐겨찾기**: 객체 제목 옆 별, 트리 상단 "즐겨찾기만" 토글, 연결 개요에 즐겨찾기 목록.
- **태그**: 태그 칩 클릭 → `/c/:cid/tags/:tag`(태그가 붙은 객체 목록, 사라진 객체 표시). 연결 개요에 태그 목록(개수).
- **ERD 연동**: 관계를 추가·수정·삭제하면 열린 ERD 그래프 쿼리를 무효화해 가상 FK(파선)·의미 관계(점선)가 바로 보인다. ERD 사이드 패널에 "관계 추가"(키 탭 폼으로 이동).
- 편집 후 검색·상세·트리 관련 쿼리 무효화.

## 4. 검증
- 서버: 권한 매트릭스(read는 쓰기 403, 낯선 사용자 404, 즐겨찾기는 본인 것만), 버전 충돌 409 + `current`, 관계 검증 422 각 규칙, 재수집 후 overlay 유지(같은 id), 이력 기록·페이지, 태그 집계, 검색 반영(태그로 검색됨), PG 통합.
- 웹: 편집·취소·저장, read 사용자 편집 UI 없음, 409 비교 화면 두 경로, 관계 폼 검증 메시지, 이력 표시, 즐겨찾기 토글·트리 필터, 태그 페이지, ERD 쿼리 무효화.
- 실서버 + headless Chrome: 설명·태그 편집 → 재수집 → 유지, 가상 FK 추가 → ERD 파선, 두 창 동시 수정 → 충돌 화면.

## 5. 검증 결과

- 테스트: adapters 193, core 314, server 544(스테이지 PG, 메모리·PG 두 스택), web 229, 동결 확장 254. 전체 2회 연속 통과.
- 실서버 + headless Chrome: 팀 설명·태그 편집 → 태그로 바로 검색됨 → 가상 FK 추가 → ERD에 `virtual_fk` 간선 → 두 창 동시 수정 시 충돌 비교 화면 → read 사용자 편집 UI 없음 → 재수집 후 overlay 유지 → 이력(바뀐 항목만, 한국어 라벨).
- codex 교차 리뷰: 1차 10건 중 9건 수정(편집 초안이 다른 객체로 저장, 편집 중 재조회로 버전 우회, 가상 FK 동시 생성 중복, 다중 인스턴스 검색 갱신 경합, 실패한 검색 갱신 미복구, 저장 직후 검색 지연, 객체 이력 잘림, 충돌 덮어쓰기 값 손실, 태그 화면 갱신), 1건은 한계로 문서화(§2.1 검증-쓰기 사이 게시).
