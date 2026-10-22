# GPTDBA

GPTDBA는 팀이 함께 쓰는 DB 메타데이터 웹 허브입니다. Oracle·PostgreSQL·MariaDB의 스키마 객체를 수집하고, 사용자가 쓴 설명·태그·가상 FK(overlay)를 수집 메타데이터와 분리해 보존하며, 검색·React Flow ERD·DDL 조회를 권한에 맞춰 제공합니다.

## 웹 앱 현황

- 구성: npm workspaces (`packages/core`, `packages/adapters`, `apps/server` Fastify, `apps/web` React + Vite). 앱 저장소는 `pgvector`·`pg_trgm`이 있는 PostgreSQL이고, 원본 DB 비밀번호는 `GPTDBA_MASTER_KEY`로 봉투 암호화합니다.
- PostgreSQL·MariaDB 어댑터는 실서버로 검증했습니다. **Oracle은 실서버 검증이 없습니다**(가짜 드라이버 테스트와 수용 테스트 fixture만 있고, `GPTDBA_TEST_ORACLE_URL`을 설정하면 실행됩니다). `oracledb`는 thin 모드라 Instant Client가 필요 없습니다.
- ERD는 React Flow 화면이며 연결당 여러 다이어그램을 저장할 수 있습니다.
- 의미 검색은 **옵트인**입니다. `OPENAI_API_KEY`와 연결별 관리자 승인이 필요하고, `GPTDBA_SEMANTIC_SEARCH=off`로 서버 전체를 끌 수 있습니다. 문자열 검색은 항상 동작합니다.
- 운영: 이미지 하나(`deploy/Dockerfile`)가 API와 웹을 같은 origin에서 서빙합니다. `compose.deploy.yaml`이 Portainer/Traefik 스택입니다. [docs/runbooks/deploy.md](docs/runbooks/deploy.md), [docs/runbooks/backup-restore.md](docs/runbooks/backup-restore.md), 인수인계는 [docs/STATUS.md](docs/STATUS.md).

## VS Code 확장 (동결)

아래 내용은 저장소 루트 `src/`의 초기 VS Code 확장 MVP 설명입니다. **동결** 상태이며 새 기능을 넣지 않습니다. 이후 웹 API를 쓰는 얇은 IDE 클라이언트로 대체됩니다(GPTWEB-15).

GPTDBA 확장은 로컬 데이터베이스 메타데이터 검색, 테이블 중심 ERD 탐색, SQL 초안 생성, 메타데이터 기반 영향도 분석을 제공하는 VS Code MVP입니다.

현재 구현은 의도적으로 작고 서비스 우선 구조로 되어 있습니다. 
확장 명령 연결, 타입이 잡힌 메타데이터 계약, 로컬 JSON 메타데이터 저장소, 결정적인 mock AI provider, 전역 DB 프로필 관리, Explorer 사이드바의 DB 프로필 뷰, 활성 프로필 기반 인덱싱 흐름, 그리고 첫 PostgreSQL 어댑터 계약 구현이 포함됩니다.

## MVP 기능

- 정규화된 데이터베이스 메타데이터를 확장 전역 저장소 경로 아래 JSON 파일로 로컬 저장
- 인덱싱된 테이블과 컬럼을 자연어식 키워드로 검색
- 저장된 FK 메타데이터를 바탕으로 VS Code Webview 페이지에서 테이블 중심 ERD 탐색
- 구성된 AI provider 인터페이스를 통해 메타데이터 컨텍스트로 SQL 초안 생성
- 메타데이터 관계를 바탕으로 영향도 가능성 분석
- Explorer 사이드바에서 저장된 DB 프로필을 탐색하고 활성화
- 더 풍부한 뷰를 나중으로 미루고, 현재는 입력창과 정보 메시지 중심으로 명령 실행

## 현재 구현

이 확장은 다음 명령을 제공합니다.

- `GPTDBA: Index Database Metadata`
- `GPTDBA: Add Database Profile`
- `GPTDBA: Set Active Database`
- `GPTDBA: List Database Profiles`
- `GPTDBA: Search Tables and Columns`
- `GPTDBA: Open ERD Around Table`
- `GPTDBA: Generate SQL Draft`
- `GPTDBA: Analyze Table Impact`

`GPTDBA: Add Database Profile`은 모달 Webview 폼으로 연결 정보를 전역에 저장하고, `GPTDBA: Set Active Database`는 어떤 프로필을 활성으로 사용할지 정합니다. Explorer 사이드바 뷰에서는 저장된 프로필을 보여주므로 바로 활성화할 수 있습니다.

사이드바에는 프로필 추가, 트리 새로고침, 활성 DB 인덱싱용 빠른 동작도 있습니다. 각 프로필은 마지막 인덱싱 시각을 보여주므로 어떤 DB가 오래됐는지 쉽게 확인할 수 있습니다. 또한 프로필 행에는 활성화, 연결 문자열 복사, 인덱스 제외 설정용 컨텍스트 메뉴도 제공합니다.

`GPTDBA: Index Database Metadata`는 현재 활성화된 DB 프로필을 로컬 JSON 저장소에 인덱싱합니다. 활성 프로필이 없으면 먼저 프로필을 추가하거나 활성화하라는 안내를 합니다. 서비스 계층과 `JsonMetadataStore`는 이미 메타데이터 저장과 읽기를 지원하며, 테스트는 fixture를 사용해 저장소와 서비스 동작을 검증합니다.

인덱스 제외는 프로필별입니다. 사용자는 마지막으로 인덱싱된 스냅샷에서 테이블을 직접 선택해 제외할 수 있고, `schema.table` 기준 정규식도 추가할 수 있습니다. 예를 들면 `^public\.tmp_` 또는 `^audit\.` 같은 패턴입니다. 제외된 테이블과 그 컬럼, 키, 인덱스, 관계는 로컬에 저장되기 전에 제거됩니다.

`GPTDBA: Open ERD Around Table`은 요청한 테이블을 중심으로 SVG ERD를 보여주는 Webview 페이지를 엽니다. 페이지는 중심 테이블을 강조하고, 각 테이블 노드에 인덱싱된 컬럼을 표시하며, 가까운 테이블과의 FK 관계를 저장된 메타데이터 스냅샷에서 그립니다. 테이블 노드를 클릭하면 같은 페이지가 그 테이블 중심으로 다시 그려지고, 1-hop과 2-hop 범위를 전환할 수 있습니다.

ERD 페이지는 로컬 semantic overlay도 지원합니다. 사용자는 실제 데이터베이스 FK가 아닌 테이블 비고와 의미상 관계를 추가할 수 있습니다. 이 정보는 확장 전역 저장소 아래 `semantic-overlays.json`에 저장되며 데이터베이스 스키마는 수정하지 않습니다.

상태바 아이템은 활성 DB 프로필과 마지막 인덱싱 시각을 보여줍니다. 클릭하면 활성 프로필에 대한 메타데이터 인덱싱이 실행됩니다.

검색은 현재 JSON 저장소 안에서 lexical 방식으로 동작합니다. `AiProvider` 인터페이스에는 embeddings와 completion이 포함되어 있어서, vector ranking과 실제 provider를 서비스 코드를 바꾸지 않고 추가할 수 있습니다.

## 로컬 저장소

`JsonMetadataStore`는 전달받은 디렉터리 아래 `metadata.json`에 메타데이터 스냅샷 하나를 저장합니다. VS Code 확장 안에서는 그 디렉터리가 `context.globalStorageUri.fsPath`입니다.

`JsonSemanticOverlayStore`는 ERD 주석과 의미상 관계를 같은 디렉터리의 `semantic-overlays.json`에 저장합니다. 이 데이터는 프로필 단위로 분리되어 있으며 인덱싱된 데이터베이스 메타데이터와는 별개입니다.

JSON 저장소는 native packaging 리스크를 피하기 위한 MVP 선택입니다. `MetadataStore` 인터페이스는 나중에 SQLite, DuckDB, Neo4j, Qdrant, pgvector 또는 다른 백엔드로 옮길 수 있게 경로를 열어둡니다.

## AI Provider

기본 provider 설정값은 `mock`입니다.

```json
"gptdba.defaultAiProvider": "mock"
```

현재 명령 wiring은 `MockAiProvider`를 생성합니다. 이 provider는 결정적인 embeddings와 결정적인 SQL 초안을 반환하므로 로컬 개발과 테스트를 재현 가능하게 유지합니다.

확장 manifest에는 이미 `openai`와 `ollama`가 provider 설정값으로 예약되어 있지만, 이 MVP에서는 실제 OpenAI와 Ollama adapter는 구현되지 않았습니다.

## PostgreSQL Adapter

PostgreSQL이 첫 실제 데이터베이스 어댑터입니다. `PostgresAdapter`는 연결 테스트와 `information_schema`를 통한 비시스템 스키마 인트로스펙션을 할 수 있습니다.

현재 PostgreSQL 인트로스펙션은 catalog, schema, table/view, column을 정규화합니다. primary key, foreign key, index는 이 MVP의 PostgreSQL adapter 출력에서는 비어 있지만, 공유 메타데이터 모델과 fixture 데이터는 관계 기반 서비스가 의존하는 엔티티를 포함합니다.

## 안전 모델

생성된 SQL은 초안일 뿐이며 자동 실행되지 않습니다.

이 MVP는 row 데이터가 아니라 메타데이터를 중심으로 설계되었습니다. SQL 초안 프롬프트는 테이블명, 컬럼명, 매칭 이유 같은 retrieved metadata context를 사용합니다.

데이터베이스 비밀번호와 API key 같은 비밀 정보는 프로필 기반 연결 관리가 추가되면 VS Code SecretStorage에 넣는 것을 전제로 합니다. 현재 PostgreSQL adapter는 비밀번호를 메서드 인자로 받으며 저장하지 않습니다.

전역 DB 프로필은 VS Code global state에 저장되고, 각 프로필의 비밀번호는 SecretStorage에 저장됩니다.

원격 AI provider는 아직 연결되지 않았습니다. 추가될 때는 UI가 metadata egress를 명시적으로 드러내야 하며, 로컬 전용 provider 동작은 Ollama로 구현할 수 있습니다.

## 개발

의존성을 설치합니다.

```bash
npm install
```

테스트를 실행합니다.

```bash
npm test
```

TypeScript를 컴파일합니다.

```bash
npm run compile
```

개발 중 TypeScript를 감시합니다.

```bash
npm run watch
```

## 프로젝트 구조

- `src/domain/types.ts`: 정규화된 메타데이터, 그래프, 검색, AI, 연결 타입
- `src/store/jsonMetadataStore.ts`: 로컬 JSON persistence와 lexical search
- `src/store/jsonSemanticOverlayStore.ts`: 로컬 ERD 비고와 의미상 관계 overlay
- `src/services/*`: search, ERD, SQL draft, impact 서비스
- `src/services/databaseIndexingService.ts`: 활성 프로필 메타데이터 인덱싱 흐름
- `src/services/databaseStatusBar.ts`: 활성 DB 프로필용 상태바 라벨 포맷
- `src/ai/mockAiProvider.ts`: 테스트와 로컬 개발용 결정적 provider
- `src/adapters/postgresAdapter.ts`: 첫 PostgreSQL adapter
- `src/profiles/databaseProfiles.ts`: 전역 DB 프로필 저장과 활성 프로필 선택
- `src/views/erdWebview.ts`: SVG ERD Webview 렌더링
- `src/extension.ts`: VS Code activation과 command 등록
- `test/*.test.ts`: domain, store, services, adapter, command handler를 위한 focused Vitest coverage
