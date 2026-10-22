# ADR GPTWEB-5 웹 아키텍처·API 경계·재사용 판단

- 상태: 승인(스택·확장·인증은 사용자 결정 2026-10-22). "제안"으로 표시한 항목은 해당 이슈에서 확정한다.
- 입력: GPTWEB-1~3 결정 문서, `docs/analysis/gptweb-16-erd-ux.md`, 코드 인벤토리(main `d84d090`).

## 1. 결정 요약
| 항목 | 결정 |
|---|---|
| 백엔드 | Node.js + TypeScript + **Fastify** (JSON Schema 검증, 훅으로 인증·권한 가드) |
| 프런트 | **React + Vite**. ERD는 React Flow + ELK 유지, 데이터 그리드는 GPTWEB-9에서 Glide(alpha) 유지/교체 평가 |
| 저장소 구조 | **npm workspaces 모노레포**: `packages/core`, `packages/adapters`, `apps/server`, `apps/web` |
| 앱 저장소 | PostgreSQL + pgvector + pg_trgm (확정, GPTWEB-17). 원본 데이터는 관계형, ERD 화면 상태는 JSONB |
| 대상 DB | Oracle·PostgreSQL·MariaDB 동등 1차 지원, 차이는 capability(GPTWEB-2) |
| VS Code 확장 | **동결 후 폐기 예정.** 새 기능은 웹에만. 후속(GPTWEB-15)에서 웹 API를 쓰는 얇은 IDE 클라이언트로 재작성 |
| 인증 | **자체 계정 먼저**(ID/비밀번호, 서버 쿠키 세션). `AuthProvider` 포트로 분리해 OIDC를 나중에 추가 |
| 검색 | `SearchBackend` 포트, 최초 구현 PostgreSQL(pg_trgm + pgvector). OpenSearch 제외 |

선택 근거:
- 도메인(`src/domain`), 어댑터 SQL·capability(`src/adapters`), ERD 순수 로직(`src/core/erd*`, `src/webviews/erd`)을 그대로 옮길 수 있는 유일한 선택이 TS다. 비TS 스택은 어댑터 약 1.4k LOC와 도메인·ERD를 재작성해야 한다.
- 서버와 웹이 타입을 공유해 API 계약 변경을 컴파일 단계에서 잡는다(TDD 방침과 일치).
- Fastify는 NestJS보다 가볍고 현재 코드(함수·클래스 중심)에 얹는 비용이 작다. 규모가 커져 DI 관례가 필요해지면 재검토.
- `oracledb` 6.x thin 모드는 Instant Client 없이 동작해 컨테이너 배포가 단순하다. 단, 현재 easy connect(`host:port/service`)만 지원하므로 TNS·wallet·TLS·NNE가 필요하면 GPTWEB-7에서 thick 모드를 평가한다.
- 임베딩이 Python을 요구하면 별도 워커로 분리할 수 있다(외부 API 호출이면 TS로 충분).

## 2. 패키지 경계
```
packages/core      domain 타입·guard·overlay 규칙, 순수 presentation(행 수·태그·ERD 카드), 포트 인터페이스
packages/adapters  DatabaseAdapter 구현(oracle, postgres, mariadb) + capability, 드라이버 의존은 여기만
apps/server        Fastify: 라우트·DTO 검증·인증/권한 가드·서비스·리포지토리(Postgres)·수집 잡
apps/web           React: 셸·트리·검색·상세·DDL·다중 ERD·overlay 편집, API 클라이언트
```
- 규칙: `packages/*`는 Fastify·React·VS Code·`fs`를 import하지 않는다. `apps/web`은 `packages/core`만, `apps/server`는 둘 다 사용.
- 기존 확장 코드는 이전이 끝날 때까지 저장소 루트(`src/`)에 동결 상태로 둔다. 옮긴 모듈은 이동 커밋으로 추적하고, 확장 폐기 시 루트 `src/`·`views/`를 삭제한다.

## 3. 포트 (GPTWEB-20에서 계약 테스트와 함께 확정)
| 포트 | 책임 | 비고 |
|---|---|---|
| `DatabaseAdapter` | 연결 테스트, 객체·컬럼·키·인덱스 수집, DDL/source, 데이터 미리보기, capability·DB 버전 | 현 `DbAdapter`를 `(connectionSpec, credentials, ctx{signal, timeoutMs})`로 변경. 서버는 풀·동시성 제한·read-only 트랜잭션 |
| `MetadataRepository` | 정규화 객체 조회, 수집 버전, 관계형 전용 쿼리 | 현 `MetadataStore` 질의 의미 유지. `metadataStoreContract` 테스트를 새 구현 적합성 검증으로 재사용 |
| `OverlayRepository` | 설명·태그·사용 상태(auto/manual)·가상 FK·변경 이력 | 낙관적 락(version) |
| `DiagramRepository` | 다중 ERD 정의·레이아웃 | GPTWEB-16 상태 모델 |
| `SearchBackend` / `SearchService` | 색인·증분 갱신·검색 / 정확·부분·의미 검색 정책 | 권한·연결 필터는 후보 생성 단계에서 |
| `AuthProvider`, `PermissionService` | 로그인·세션 / 연결별 권한 판정 | OIDC는 `AuthProvider` 추가 구현 |
| `SecretVault` | 원본 DB 자격증명 암호화 저장 | 제안: 앱 마스터 키(환경변수·파일)로 AES-GCM 봉투 암호화, Vault/KMS는 후속 포트 구현 |

## 4. 반드시 지킬 불변식 (GPTWEB-1~4 반영)
1. **연결(=기존 profile) 격리**: 모든 리포지토리 쿼리는 `connection_id = $1`로 한정. 다른 연결의 id를 섞으면 거부.
2. **수집 버전**: 읽기 API는 `?collection=<id>`(없으면 최신 완료 수집). 응답에 `collectionId` 포함. 수집은 트랜잭션으로 게시해 부분 결과를 노출하지 않음. 실패 시 이전 성공 버전 유지.
3. **schema object 타입**: 관계형 전용 API는 table/view만. 비관계형 id는 빈 결과(GPTWEB-2 규칙).
4. **overlay 분리·보존**: 재수집이 사용자 주석과 manual 상태를 덮어쓰지 않음(GPTWEB-3 규칙). 객체별 전체 재작성 없는 배치 upsert.
5. **비밀**: 비밀번호는 쓰기 전용. API 응답·로그·에러 메시지에 노출 금지(`describePostgresError`식 마스킹).
6. **권한**: 라우트 가드 + 서비스 계층 이중 검사. 메타데이터 읽기와 행 데이터 미리보기 권한 분리.

## 5. API 경계 초안 (REST, `/api/v1`)
| 리소스 | 설명 | 포트 |
|---|---|---|
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | 세션 발급·현재 사용자·권한 요약 | AuthProvider |
| `GET/POST /connections`, `GET/PATCH/DELETE /connections/:cid` | 연결 정의(비밀번호 쓰기 전용) | ConnectionRepository, SecretVault |
| `POST /connections/:cid/test` | 연결 테스트 | DatabaseAdapter |
| `GET/PUT /connections/:cid/permissions` | 연결별 사용자 권한 | PermissionService |
| `POST/GET /connections/:cid/collections`, `GET .../collections/:id` | 수집 실행(비동기 잡)·이력·상태 | DatabaseAdapter → MetadataRepository |
| `GET .../collections/:a/diff/:b` | 버전 비교(GPTWEB-23) | MetadataRepository |
| `GET /connections/:cid/schemas` | 스키마 목록 | MetadataRepository |
| `GET /connections/:cid/objects?schema=&kind=&cursor=` | 모든 kind 목록 | MetadataRepository |
| `GET .../objects/:oid` | 객체 상세(+overlay) | MetadataRepository, OverlayRepository |
| `GET .../objects/:oid/{columns,keys,indexes}` | 관계형 전용 | MetadataRepository |
| `GET .../objects/:oid/ddl` | capability `sourceKinds` 확인 후 원본 DB 조회, 감사 대상 | DatabaseAdapter |
| `GET .../objects/:oid/preview?limit=` | 행 데이터, 별도 권한·행 제한·감사 | DatabaseAdapter |
| `GET .../objects/:oid/impact?depth=` | 영향도(FK + 의존성 GPTWEB-25) | MetadataRepository |
| `GET /connections/:cid/search?q=&mode=` | 하이브리드 검색 | SearchService |
| `GET/POST .../diagrams`, `GET/PUT/DELETE .../diagrams/:did`, `GET .../diagrams/:did/graph` | 다중 ERD | DiagramRepository, MetadataRepository |
| `GET/PUT .../overlays/objects/:oid`, `.../overlays/columns/:colId`, `GET/POST/DELETE .../overlays/relations` | 팀 overlay | OverlayRepository |
| `GET .../history?target=` | overlay 변경 이력 | OverlayRepository |

에러 모델: `{ code, message, details? }`, 401/403/404/409(버전 충돌)/422(검증)/503(원본 DB 접속 실패·타임아웃). 미지원 capability는 409가 아니라 422 `unsupported_capability`.

## 6. 다중 ERD 상태 모델
`docs/analysis/gptweb-16-erd-ux.md` "웹 ERD 상태 모델" 채택. 요점: 다이어그램 = `objectIds + expand 규칙 + layout JSONB`. 그래프는 서버가 계산, 위치는 객체 id 기준으로 저장(노드 구성이 바뀌어도 유지). 탭별 독립 상태, 편집은 해당 노드만 갱신.

## 7. 재사용 판단 (요약)
| 대상 | 판단 |
|---|---|
| `src/domain/*` | 그대로 → `packages/core` (overlay에 작성자·버전 필드 추가) |
| `src/adapters/*` | 수정 → `packages/adapters` (풀링, 자격증명 인자 변경, 취소·타임아웃) |
| MariaDB 어댑터 | 신규(GPTWEB-21) |
| `src/store/metadataStore.ts` 포트 | 수정 → `MetadataRepository` (collectionId, 검색 분리) |
| `snapshotMetadataStore.ts` | 재작성(정규화 SQL). 계약 테스트는 재사용 |
| `src/store/json*` | 폐기(가져오기 입력으로만) |
| `src/store/postgres/migrations.ts` | 패턴 재사용, 스키마 재설계(GPTWEB-17) |
| `databaseIndexingService.ts` | 수정: 비동기 잡, 진행률, 실패 격리 |
| `tableSearchService.ts` | 점수 정책만 SearchService로 이식 |
| `src/core/erd*`, `rowCountPresentation`, `semanticTagPresentation`, `i18n` | 대부분 재사용 |
| `profileScope`, `databaseCommandController`, 명령 입력·프로필 폼 | 폐기(검증 규칙만 참고) |
| `src/profiles/databaseProfiles.ts` | 재작성(서버 암호화 저장·소유자·권한) |
| `src/webviews/erd/*` | 수정 후 재사용(postMessage → API 클라이언트) |
| `src/webviews/tableDataGrid/*` | 수정(서버 페이지네이션), 라이브러리 재평가 |
| `src/views/*`, `src/extension.ts` | 폐기. 화면 요구·문구 명세로만 활용 |

## 8. 열린 항목 (담당 이슈)
| 항목 | 제안 기본값 | 이슈 |
|---|---|---|
| 권한 단계 | 연결 단위 `read`/`collect`/`edit`/`admin` + 행 미리보기 별도 플래그 | GPTWEB-6 |
| 자격증명 보관 | 앱 마스터 키 봉투 암호화, Vault/KMS 후속 | GPTWEB-6 |
| 수집 실행 | 서버 프로세스 내 잡 큐(동시 1/연결), 주기 수집은 후속 | GPTWEB-7, 15 |
| 수집 버전 보존 | 최근 N개(기본 10) + 수동 고정 | GPTWEB-17 |
| overlay 동시 편집 | 낙관적 락(version), 409 응답 | GPTWEB-4, 11 |
| 임베딩 프로바이더·외부 전송 | 미정(사내 정책 확인 필요) | GPTWEB-18 |
| Oracle 접속 요구(TNS/wallet/TLS) | thin 우선, 필요 시 thick | GPTWEB-7 |
| 미리보기·DDL 노출 정책 | 별도 권한 + 행 제한 + 감사 로그 | GPTWEB-14, 31 |
| 그리드 라이브러리 | Glide 유지 vs TanStack Table | GPTWEB-9 |
| ERD 증상 확정 | S1/S2/S3 수동 재현으로 확정 | GPTWEB-16 |

## 9. 다음 단계
1. GPTWEB-20: 포트 계약과 계약 테스트 확정.
2. 모노레포 골격: `packages/core`로 domain 이동(테스트 동반), `apps/server` Fastify 헬스체크, `apps/web` Vite 셸.
3. GPTWEB-17: 정규화 스키마·pgvector 마이그레이션(stage 서버 pgvector 설치 필요).

## 10. 골격 (구현됨)
- 구성: `packages/core`(domain 3종 + fixtures + `ApiError`/`HealthResponse` 계약, CJS로 `dist` 빌드), `apps/server`(Fastify `buildServer({ healthCheck })` + `main.ts`, `GET /api/v1/health`, `{ code, message }` 오류 모델, `HealthProbe` 포트 + Postgres 구현), `apps/web`(React + Vite 셸, 타입 API 클라이언트, `/api` → `localhost:8787` 프록시). 루트 `workspaces: ["packages/*", "apps/*"]`.
- 모듈 형식: 복사한 domain 소스가 확장자 없는 상대 import를 쓰므로 core·server는 CJS(루트 확장과 동일)로 통일. 웹은 타입만 import한다. ESM 전환은 `packages/adapters` 도입 시 재검토.
- 실행: `npm run dev:server`(루트 `.env`의 `DATABASE_URL`, `PORT` 기본 8787), `npm run dev:web`. 테스트 `npm run test:workspaces`, 빌드 `npm run build:workspaces`. DB 통합 테스트는 `GPTDBA_TEST_DATABASE_URL` 설정 시에만 실행. 서버·웹의 test/build는 먼저 core를 빌드한다(pre 스크립트).
- core는 이동이 아니라 **복사**했다. 동결되어 곧 삭제될 확장의 `src/domain`을 건드리면 vsce 패키징·확장 테스트가 깨질 위험만 있고 이득이 없다. 웹 쪽 core가 단일 진실 원천이며 확장 사본은 동기화하지 않는다. `.vscodeignore`에 `packages/**`, `apps/**`를 추가해 .vsix에서 제외했다.
