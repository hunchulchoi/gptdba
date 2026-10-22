# 앱 저장소 백업·복구 runbook (GPTWEB-17 §4.3)

대상: 앱 스키마 `gptdba`(설정 가능, `GPTDBA_SCHEMA`) 하나. PostgreSQL ≥ 14. 시크릿(`connection_secrets`)은 봉투 암호화된 값만 덤프에 들어가며, 키(KEK)는 DB 밖에 있으므로 덤프와 **별도로** 보관한다.

## 1. 언제
- 마이그레이션 직전(필수): `npm run migrate`를 실행하기 전에 덤프한다. down 마이그레이션은 없으므로 이 덤프가 유일한 되돌리기 수단이다.
- 정기 백업: 운영 환경의 스케줄러로 매일 1회. 덤프 파일은 DB 서버와 다른 곳에 둔다.

## 2. 도구
`pg_dump`/`pg_restore`는 **서버 메이저 버전 이상**이어야 한다(stage 서버 18.6). macOS 개발 머신에서는 `brew install libpq` 후 PATH에 없을 수 있다(`/opt/homebrew/opt/libpq/bin`).

```bash
export PG_BIN=/opt/homebrew/opt/libpq/bin     # PATH에 있으면 생략
set -a; . ./.env; set +a                        # PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE
```

## 3. 백업
```bash
SCHEMA=${GPTDBA_SCHEMA:-gptdba}
# PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD를 환경에 둔다(.env의 값; URL 인자 금지)
$PG_BIN/pg_dump -Fc -n "$SCHEMA" --no-owner --no-privileges \
  -f "gptdba-$(date +%Y%m%d-%H%M%S).dump"
```
- `-n`은 앱 스키마만 담는다. `vector`/`pg_trgm` 확장은 DB 단위이고 덤프에 없다(복구 대상 DB에 이미 있어야 한다. 마이그레이션 preflight와 같은 조건).
- 앱 role로 실행할 수 있다(스키마 소유자).
- **비밀번호를 명령줄 인자(연결 문자열 포함)로 넘기지 않는다.** 인자는 `ps`, 셸 히스토리, 실패 시 오류 메시지에 남는다. `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE`와 `PGPASSWORD`(또는 `PGPASSFILE`/`~/.pgpass`) 환경 변수로 전달하고, 위 명령처럼 인자 없이 실행한다(`export`로 올린 `PG*`가 있으면 URL 인자는 필요 없다).

## 4. 복구
### 4.1 새 DB/클러스터로 (권장)
```bash
createdb gptdba_restore                              # CREATEDB 권한 필요
psql gptdba_restore -c 'create extension if not exists vector; create extension if not exists pg_trgm;'   # DB 관리자
$PG_BIN/pg_restore --exit-on-error --no-owner --no-privileges -d gptdba_restore gptdba-<ts>.dump   # 접속 정보는 PG* 환경 변수
```
### 4.2 같은 DB 안에서 (리허설, CREATEDB 권한이 없을 때)
덤프는 스키마 이름을 담고 있어 다른 이름으로 바로 복원할 수 없다. 원본 스키마를 먼저 비켜 놓는다.
```sql
alter schema gptdba rename to gptdba_src;           -- 비교용으로 보관
```
```bash
$PG_BIN/pg_restore --exit-on-error --no-owner --no-privileges -d "$PGDATABASE" gptdba-<ts>.dump
```
확인이 끝나면 `drop schema gptdba_src cascade;`. **운영 스키마에서는 이 방법을 쓰지 않는다**(복구 실패 시 이름을 되돌려야 한다). 운영 복구는 4.1로 새 DB를 만들어 확인한 뒤 연결을 전환한다.

## 5. 검증 (완료 조건)
1. `schema_migrations`: 버전·이름·checksum이 원본과 같다.
   `select version, name, encode(checksum,'hex') from <schema>.schema_migrations order by 1;`
2. 테이블별 행 수가 원본과 같다(`information_schema.tables`를 돌며 `count(*)`).
3. 제약·인덱스 개수가 원본과 같다(`pg_constraint`, `pg_indexes`).
4. `overlay_history`가 여전히 append-only다: `update <schema>.overlay_history set version = version;` 가 `overlay_history is append-only`로 실패해야 한다(트리거 복원 확인).
5. 서버 smoke: 복구한 스키마를 가리키게 서버를 띄우고 `GET /api/v1/health` → 200, `schema.ok = true`, `expected == current`. 최신 collection 조회, overlay 조회가 된다.
6. 복구한 DB로 `npm run migrate -w @gptdba/server`를 실행하면 `already at <n>, nothing to apply`.

## 5.1 운영(컨테이너) 환경 보충 (GPTWEB-13)
- **무엇이 덤프에 들어가나**: `-n <schema>` 하나로 사용자·세션·연결·시크릿(암호문)·수집 메타데이터·overlay와 `overlay_history`·가상 FK·다이어그램(위치 포함)·즐겨찾기·검색 문서와 **임베딩 벡터**(`embeddings.embedding`)가 모두 들어간다. 확장(`vector`, `pg_trgm`)은 덤프에 없으므로 복구 대상 DB에서 superuser가 먼저 `create extension`을 해 둬야 한다. 벡터 컬럼은 같은 `vector` 타입과 차원이 필요하다.
- **스케줄**: 운영 DB 컨테이너(`postgres`)를 가진 호스트에서 cron 등으로 매일 덤프하고, 호스트 밖으로 복사한다. 비밀번호는 `docker` 명령줄이 아니라 환경에서만 넘긴다(명령줄 인자는 `ps`에 보인다). 값 없이 `-e PGPASSWORD`만 쓰면 docker CLI가 호출 셸의 환경 변수를 컨테이너로 전달한다.
  ```bash
  # /etc/gptdba-backup.env (권한 600, 내용: PGPASSWORD=...) 를 스크립트 안에서만 읽는다
  set -a; . /etc/gptdba-backup.env; set +a
  docker exec -e PGPASSWORD postgres pg_dump -U gptdba_app -Fc -n gptdba --no-owner --no-privileges gptdba > "gptdba-$(date +%F).dump"
  ```
  대안: 컨테이너 안에 `~/.pgpass`(600)를 두고 `PGPASSFILE`로 가리킨다. 어느 쪽이든 비밀번호를 스크립트 본문·셸 히스토리에 적지 않는다.
- 마이그레이션이 든 릴리스 배포 직전에는 항상 수동 덤프(deploy.md §3).

### MASTER KEY 백업
- `GPTDBA_MASTER_KEY`/`GPTDBA_MASTER_KEY_ID`는 DB 밖(Portainer 스택 변수)에만 있다. **이 키가 없으면 덤프를 복구해도 저장된 원본 DB 비밀번호를 복호화할 수 없다**(연결마다 비밀번호를 다시 입력해야 한다. 메타데이터·overlay는 영향 없음).
- 키는 비밀번호 관리자(또는 오프라인 금고)에 id와 함께 보관하고, 덤프와 같은 위치에 두지 않는다. 키를 교체했다면 이전 id의 키도 `secrets:rewrap`이 끝날 때까지 보관한다.
- 복구 후 확인: 복구한 DB로 서버를 띄우고, 연결 "테스트"(`POST /api/v1/connections/:cid/test`)가 성공하면 복호화가 된 것이다.

### 임베딩 재생성
벡터는 파생 데이터라 유실돼도 복구할 수 있다(OpenAI 호출 비용만 든다).
1. 복구 후 서버가 `OPENAI_API_KEY`와 같은 모델·차원(`GPTDBA_EMBEDDING_MODEL`/`GPTDBA_EMBEDDING_DIMENSION`)으로 켜져 있는지 확인한다.
2. `GET /api/v1/connections/:cid/semantic`로 대기/실패 수를 본다. 대기 문서는 워커 sweep(기본 5분)이 자동으로 채운다.
3. 실패가 남아 있으면 admin이 `POST /api/v1/connections/:cid/semantic/retry`. 모델·차원을 바꿨다면 새 모델 기준으로 전체가 다시 대기 상태가 된다.
4. 의미 검색을 쓰지 않으면 이 절은 건너뛴다(어휘 검색은 영향 없음).

### 복구 검증 요약 (운영)
위 5번 항목에 더해: (a) `GET /api/v1/health`가 200, `schema.ok=true`, `collector=active`; (b) 웹 로그인 → 연결 목록 → 최신 수집 객체 → overlay 설명·ERD 위치가 원본과 같음; (c) 연결 "테스트" 성공(MASTER KEY 확인); (d) 의미 검색을 쓰면 `/semantic` 상태 확인.

## 6. 리허설 스크립트
`apps/server/scripts/rehearse-backup-restore.ts`가 위 절차(4.2)를 임시 스키마 `gptdba_test_<hex>`에서 자동 수행한다. 접속 정보는 `DATABASE_URL`에서 `PG*` 환경 변수로 바꿔 자식 프로세스에만 넘기며, 도구 실패는 `pg_dump failed (exit N)`과 마스킹된 stderr 첫 줄만 출력한다(`src/store/postgres/pgTools.ts`). 실제 `gptdba` 스키마는 건드리지 않고, 끝나면 모두 DROP한다.
```bash
cd apps/server
PG_BIN=/opt/homebrew/opt/libpq/bin npx tsx --env-file=../../.env scripts/rehearse-backup-restore.ts
```
단계: 마이그레이션 → 리포지토리로 데이터 적재(수집 50객체/컬럼 50, overlay·이력·관계·ERD·즐겨찾기) → `pg_dump -Fc -n` → 원본 스키마 rename → `pg_restore` → 5번 검증 1–5 → DROP.

## 7. 리허설 결과 (2026-10-22, stage PostgreSQL 18.6, pg_dump/pg_restore 18.6)
| 항목 | 결과 |
|---|---|
| 도구 | `pg_dump (PostgreSQL) 18.6` (`/opt/homebrew/opt/libpq/bin`, PATH에는 없음) |
| 적재 | users 1, connections 1, collections 1, schema_objects 50, columns 50, object_overlays 50(수집 auto 50건, 그중 1건은 사용자가 편집), column_overlays 1, virtual_relations 1, overlay_history 53, diagrams 1, user_favorites 1 |
| 덤프 | 72,737 bytes, 4.6 s |
| 복원 | 10.4 s (`--exit-on-error`, 오류 없음) |
| `schema_migrations` | 버전 [1], 이름·checksum 동일 |
| 행 수 | 22개 테이블 모두 일치 |
| 제약·인덱스 개수 | 일치 |
| 이력 append-only 트리거 | 복원 후에도 동작(UPDATE 거부) |
| 서버 smoke | `/api/v1/health` 200, `schema {expected:1, current:1, ok:true}`, 최신 collection 50객체, overlay comment·이력 53건·다이어그램 위치·즐겨찾기 조회 정상 |
| 정리 | 임시 스키마 2개(`…`, `…_src`) DROP 확인 |

한계:
- 4.1(새 DB 복원)은 **실행하지 못했다**: 앱 role에 `CREATEDB`가 없다. 같은 DB 안에서 스키마를 rename하는 4.2로 대체했다. 확장(`vector`) 의존 컬럼(`embeddings.embedding`)은 빈 테이블이라 값 복원은 검증하지 못했다.
- 시크릿 행(`connection_secrets`)은 비어 있었다. 복구 후 KEK로 복호화되는지는 SecretVault 구현(GPTWEB-6) 때 같은 절차에 추가한다.
- 대용량(수십만 컬럼) 덤프/복원 시간은 측정하지 않았다. 소규모에서 복원이 덤프보다 2배 이상 걸렸다(원격 DB 왕복·인덱스 재생성).

## 8. 새 환경 복구 재현 (2026-10-22, GPTWEB-13 완료 조건)

| 단계 | 결과 |
|---|---|
| 백업 | 운영 `gptdba` 스키마(stage PostgreSQL 18.6)를 `pg_dump -Fc -n gptdba --no-owner --no-privileges`(18.6)로 덤프, 65KB |
| 새 클러스터 | 로컬 Docker `pgvector/pgvector:0.8.7-pg18-trixie`, 빈 DB `gptdba`에 `vector`·`pg_trgm` 확장 생성 |
| 복구 | `pg_restore --exit-on-error --no-owner --no-privileges` 성공. 마이그레이션 버전 2, 사용자 1 |
| 앱 기동 | 운영 이미지(`deploy/Dockerfile`, main)를 `NODE_ENV=production`·같은 MASTER KEY로 실행 → `/api/v1/health` ok(schema 2/2, collector active), `GPTDBA_MIGRATE_ON_START=true`는 "already at 2"로 통과 |
| 로그인 | 백업 당시 관리자 계정으로 로그인 성공(`/auth/me` system admin), 웹 `/` 200 |
| 정리 | 로컬 컨테이너·이미지·덤프 파일 삭제(덤프에는 비밀번호 해시와 암호화된 원본 DB 비밀번호가 들어 있음) |

- 운영 안전장치 확인: `NODE_ENV=production`에서 `GPTDBA_COOKIE_SECURE=false`는 시작을 거부한다(정상).
- 이 재현은 연결·overlay 데이터가 없는 시점이라 원본 DB 비밀번호 복호화(MASTER KEY 필요)는 §6 리허설(스키마 내 복구)에서 검증한 결과에 기댄다.
