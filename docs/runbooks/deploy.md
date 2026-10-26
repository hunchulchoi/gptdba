# 운영 배포 runbook (GPTWEB-13)

대상: Docker 호스트 1대, Portainer CE의 Git 스택, Traefik v3 + Sablier 뒤. 이미지는 호스트에서 빌드한다(레지스트리 없음).

## 1. 구성 한눈에
| 요소 | 값 |
|---|---|
| 앱 | 이미지 1개(`deploy/Dockerfile`): Fastify API + 빌드된 웹(`apps/web/dist`)을 같은 origin(`https://gptdba.devfor.link`)에서 서빙. 컨테이너 `gptdba`, 포트 8787 |
| 스택 정의 | 저장소 루트 `compose.deploy.yaml` (Portainer Git 스택, `refs/heads/main`) |
| 앱 DB | 컨테이너 `postgres`(PostgreSQL 18 + pgvector), 네트워크 `postgres_default`. 접속 정보는 스택 환경 변수 `DATABASE_URL` |
| 프록시 | Traefik 컨테이너 `traefik`, 네트워크 `traefik_default`, 엔트리포인트 `web,websecure`. 인증서는 엔트리포인트 기본 resolver |
| 유휴 정지 | Sablier(`sablier`)가 그룹 `gptdba` 컨테이너를 유휴 시 내리고 요청 시 올린다 |

앱은 언제든 멈춰도 된다: 세션은 DB에 있고, 수집·임베딩은 재시작 후 기존 sweep이 이어받는다. 시작은 마이그레이션 확인 + 풀 생성뿐이라 수 초 안에 끝난다.

## 2. 최초 설치 (새 환경)
### 2.1 DB 준비 — 권한 분리
확장 설치는 superuser, 런타임은 최소 권한 role로 나눈다. 앱 role은 superuser가 아니며 확장을 만들지 않는다(마이그레이션 preflight는 **존재 여부만** 검사한다).

DB 관리자(superuser)가 한 번 실행:
```sql
create role gptdba_app login password '<강한 비밀번호>' nosuperuser nocreatedb nocreaterole;
create database gptdba owner gptdba_app;       -- 또는 기존 DB 사용
\c gptdba
create extension if not exists vector;          -- pgvector >= 0.8 권장
create extension if not exists pg_trgm;
revoke create on schema public from public;     -- 확장 연산자 가로채기 방지(마이그레이션 경고 해소)
-- 앱 스키마를 관리자가 미리 만들 때(앱 role에 데이터베이스 CREATE 권한을 주지 않는 경우):
create schema gptdba authorization gptdba_app;
```
앱 role이 필요로 하는 권한(위 DDL로 충족되는 것):
- 앱 스키마(`GPTDBA_SCHEMA`, 기본 `gptdba`)의 소유권 또는 `CREATE` + 객체 생성 권한: 마이그레이션이 테이블·인덱스·트리거를 만든다. 스키마를 미리 만들어 소유권을 주면 데이터베이스 `CREATE` 권한은 필요 없다.
- 확장이 설치된 스키마(보통 `public`)에 대한 `USAGE`: `vector`, `pg_trgm` 연산자·함수 사용 (PUBLIC 기본값으로 충족).
- `CONNECT` on database (기본 PUBLIC). 그 외 권한(superuser, CREATEDB, CREATEROLE, 다른 스키마 접근)은 주지 않는다.
- 마이그레이션을 배포 때마다 같은 role로 돌릴 것이므로 별도 "마이그레이션 role"을 두려면 스키마 소유 role과 런타임 role을 분리하고 런타임 role에 테이블 DML 권한을 `grant`해야 한다. 현재는 단일 role 운영을 전제한다.

접속 확인(비밀번호는 환경 변수/`.pgpass`로, 명령줄에 넣지 않는다): `select * from pg_extension where extname in ('vector','pg_trgm');`

### 2.2 시크릿 만들기
```bash
openssl rand -base64 32          # GPTDBA_MASTER_KEY (정확히 32바이트)
echo k2026-10                    # GPTDBA_MASTER_KEY_ID (키 교체 때 새 id를 쓴다)
```
**MASTER KEY는 비밀번호 관리자 등 DB와 다른 곳에 따로 보관한다.** 잃으면 저장된 원본 DB 비밀번호를 복호화할 수 없다(§ backup-restore 참고).

### 2.3 Portainer 스택
1. Stacks → Add stack → **Repository**: URL `https://forgejo.dgst.me/choihunchul/gptdba.git`, reference `refs/heads/main`, compose path `compose.deploy.yaml`.
2. **Automatic updates → Webhook** 켜기, "Force redeploy"(ForceUpdate)와 "Re-pull image"(ForcePullImage) 켜기. 웹훅 URL을 복사한다.
3. 환경 변수(아래 표) 입력 후 Deploy. 첫 배포는 이미지를 빌드하므로 몇 분 걸린다. **빈 스키마의 첫 시작은 마이그레이션이 필요**하다: `GPTDBA_MIGRATE_ON_START`의 compose 기본값이 `true`라서 컨테이너가 시작 시 스키마를 만든다(앱 role이 스키마 소유자, §2.1). 앱 role에 그 권한을 주지 않는 최소 권한 구성은 §3의 "권한 있는 role로 1회 마이그레이션"을 먼저 하고 `GPTDBA_MIGRATE_ON_START=false`로 둔다. 마이그레이션이 안 된 채 시작하면 서버가 시작 단계에서 실패해 컨테이너가 재시작을 반복한다(로그: `docker logs gptdba`).
4. 첫 관리자 만들기(마이그레이션 후, 웹 사용자 관리는 이 관리자로 로그인한 뒤). 컨테이너가 떠 있는 상태에서 한 번 실행하며, 비밀번호는 명령줄이 아니라 프롬프트(TTY) 또는 stdin으로 12자 이상을 입력한다:
   ```bash
   docker exec -it gptdba node apps/server/dist/cli/userCreateCli.js --login admin --system-admin
   # 비TTY(스크립트)에서는 -i 만 쓰고 비밀번호를 stdin으로 파이프한다. 컨테이너 환경 변수(DATABASE_URL, GPTDBA_SCHEMA)를 그대로 쓴다.
   ```
   Sablier가 컨테이너를 내렸다면 먼저 사이트에 접속해 깨운다.
5. Forgejo 저장소 Settings → Webhooks → Add (Forgejo 유형): URL = Portainer 웹훅, 이벤트 = **Create**(브랜치/태그 생성)만. 아래 §4 참고.

### 2.4 환경 변수
`compose.deploy.yaml`이 읽는 스택 변수. 값은 Portainer에만 두고 저장소에 커밋하지 않는다.
| 변수 | 필수 | 기본 | 설명 |
|---|---|---|---|
| `DATABASE_URL` | 예 | | 앱 저장소 접속 문자열(`postgres://gptdba_app:…@postgres:5432/gptdba`). 호스트 이름은 `postgres_default` 네트워크의 컨테이너 이름. **TLS 필수**: `?sslmode=verify-full&sslrootcert=/tmp/gptdba-db-ca.crt` (인증서 SAN에 `postgres`가 있어 이름까지 검증) |
| `GPTDBA_DATABASE_SSL_CA` | TLS 시 예 | | 앱 DB 서버 인증서(PEM 또는 PEM의 한 줄 base64 — Portainer에는 base64 권장, 공개 정보). 시작 시 `/tmp/gptdba-db-ca.crt`로 써서 `DATABASE_URL`의 `sslrootcert`가 가리킨다. stage PG는 자체 서명(CN=postgres, 2036-10-19 만료) → 서버 인증서를 바꾸면 이 값도 바꾼다. 받는 법: `openssl s_client -starttls postgres -connect stage.devfor.link:5432 -showcerts` |
| `GPTDBA_MASTER_KEY` | 예 | | base64 32바이트 |
| `GPTDBA_MASTER_KEY_ID` | 예 | | 키 id |
| `GPTDBA_ALLOWED_ORIGINS` | 예 | | CSRF 허용 Origin. 같은 origin 서빙이므로 `https://gptdba.devfor.link` (경로 없이) |
| `GPTDBA_TRUST_PROXY` | | `true` | Traefik 뒤라서 `X-Forwarded-For` 신뢰. 로그인 시도 제한이 클라이언트 IP를 본다 |
| `GPTDBA_COOKIE_SECURE` | | `true` | production에서 `false`는 서버가 거부 |
| `GPTDBA_SCHEMA` | | `gptdba` | 앱 스키마 이름 |
| `GPTDBA_REQUIRE_PASSKEY` | | `true` | 패스키 없는 사용자의 비밀번호 로그인을 등록 전용 세션으로 만든다(서버가 강제). `false`로 두어도 패스키가 있는 계정은 항상 패스키로만 로그인한다. 코드 기본값은 `false`, compose 기본값은 `true` |
| `GPTDBA_WEBAUTHN_RP_ID` | | `GPTDBA_ALLOWED_ORIGINS` 첫 항목의 호스트 | 운영은 `gptdba.devfor.link`. 접속 호스트이거나 그 상위 도메인이어야 한다(아니면 시작 거부). **바꾸면 등록된 패스키가 모두 쓸 수 없게 된다** |
| `GPTDBA_WEBAUTHN_RP_NAME` | | `GPTDBA` | 인증기 화면에 보이는 서비스 이름 |
| `GPTDBA_MIGRATE_ON_START` | | `true` | 서버 시작 전에 마이그레이션 실행(최신이면 변화 없음), 실패 시 컨테이너 시작 안 함. `false`는 최소 권한 구성(§3)에서만 |
| `OPENAI_API_KEY` | | 없음 | 의미 검색(옵트인). 없으면 꺼짐 |
| `GPTDBA_PREVIEW_ENABLED` | | `true` | 행 미리보기(GPTWEB-14) 서버 전체 스위치. `false`/`off`/`0`/`no`면 admin 포함 누구도 못 보고 API는 `409 PREVIEW_DISABLED`, 원본 DB는 호출하지 않으며 웹은 탭을 숨긴다. 그 밖의 값은 시작 거부 |
| `GPTDBA_PREVIEW_MAX_ROWS` | | `100` | 미리보기 1회 최대 행 수(1~100 정수). 기본 행 수는 min(20, 이 값). 범위 밖이면 시작 거부 |
| `GPTDBA_SEMANTIC_SEARCH` | | (key 있으면 on) | `off`면 서버 전체 끔 |
| `GPTDBA_AI_CLASSIFICATION` | | (key 있으면 on) | AI 업무 분류·태그 추천(GPTWEB-33, 옵트인) 서버 전체 스위치. `off`면 제공자·워커를 만들지 않는다. 의미 검색 스위치와 별개이고 같은 `OPENAI_API_KEY`를 쓴다. 연결별로 admin이 켜기 전에는 아무것도 보내지 않는다(메타데이터가 외부 모델로 나가므로 켜기 전 확인 대화상자가 목적지·모델·단계별 범위를 보여준다) |
| `GPTDBA_CLASSIFICATION_MODEL` | | `gpt-5-mini` | 분류 모델. 바꾸면 입력 해시가 달라져 전부 다시 분류한다(비용 주의) |
| `GPTDBA_AI_MAX_STAGE` | | `3` | 연결이 허용할 수 있는 최대 단계 상한. 1 메타데이터, 2 + 의존성·정제 소스 근거, 3 + 정제된 전체 소스(객체 화면에서 명시 요청한 객체만) |
| `GPTDBA_AI_OBJECT_MAX_INPUT_TOKENS` | | `40000` | (GPTWEB-34) 요청 하나의 **예상** 입력 토큰 상한(글자 수로 어림, 요청 전 계산). 넘는 객체는 보내지 않고 "보류"로 남는다(입력이 바뀌면 다시 평가). `0` = 제한 없음 |
| `GPTDBA_AI_OBJECT_MAX_OUTPUT_TOKENS` | | 제공자 기본 | 요청 하나의 출력 토큰 상한(`max_completion_tokens`로 전달). 추론 모델은 추론 토큰도 여기에 포함되므로 너무 작게 잡으면 `INVALID_OUTPUT`이 난다(4000 이상 권장) |
| `GPTDBA_AI_RUN_MAX_INPUT_TOKENS` / `GPTDBA_AI_RUN_MAX_OUTPUT_TOKENS` | | 제한 없음 | 한 연결의 한 번 실행(작업)이 쓸 수 있는 **실제** 입력/출력 토큰. 넘으면 그 실행을 멈추고 남은 객체는 다음 실행(5분 스윕·수집 게시)에서 이어간다. 반복 재시도는 없다 |
| `GPTDBA_AI_RUN_MAX_ENRICHMENTS` | | 제한 없음 | 한 번 실행에서 2·3단계(근거 보강) 요청 개수 상한. 넘으면 1단계 결과만 두고 다음 실행에서 보강 |
| `GPTDBA_AI_DAILY_MAX_TOKENS` / `GPTDBA_AI_SERVER_DAILY_MAX_TOKENS` | | 제한 없음 | 연결별 / 서버 전체의 UTC 하루 실제 입력+출력 토큰 예산. 다 쓰면 그날은 보내지 않고(메타데이터도 읽지 않음) 다음 날 이어간다 |
| `GPTDBA_AI_MAX_REQUESTS_PER_MINUTE` | | `60` | 프로세스 전체의 분당 제공자 요청 수(재시도 포함, 요청 간격을 벌려 보낸다). `0` = 제한 없음 |
| `GPTDBA_AI_MAX_RETRIES` | | `4` | 429/5xx/네트워크 오류 때 제공자 내부 재시도 횟수(지수 백오프). `0` = 재시도 없음. 객체 단위 재시도는 별도(30초부터 2배씩, 8회까지) |
| `GPTDBA_AI_PRICE_INPUT_PER_1M` / `GPTDBA_AI_PRICE_OUTPUT_PER_1M` / `GPTDBA_AI_PRICE_CACHED_INPUT_PER_1M` / `GPTDBA_AI_PRICE_CURRENCY` | | 없음 / `USD` | 100만 토큰당 단가. 입력·출력 단가가 모두 있어야 사용량 화면에 비용이 계산된다(캐시 입력 단가가 없으면 입력 단가). 계산 시점의 단가로 저장되므로 단가를 바꿔도 지난 비용은 다시 계산하지 않는다 |
| `OPENAI_BASE_URL` | | `https://api.openai.com/v1` | OpenAI 호환 프록시 주소(의미 검색과 AI 분류가 함께 쓴다) |
| `GPTDBA_AUDIT_RETENTION_DAYS` | | `365` | 감사 로그 보존 일수(GPTWEB-31). **30 이상의 정수**여야 하며 아니면 서버가 시작을 거부한다. 하루 한 번(collector lease를 가진 인스턴스) 이보다 오래된 기록을 1만 건씩 지운다. 줄이면 다음 정리 때 오래된 기록이 삭제된다(되돌릴 수 없음) |
| `LOG_LEVEL` | | `info` | |
| `GPTDBA_VERSION` | | `<package 버전>+<커밋>` | `/api/v1/health`의 `version`. 비워 두면 빌드 시점 커밋이 붙는다 |
| `GPTDBA_WEB_DIST` | | 이미지 안 `apps/web/dist` | 정적 웹 경로(보통 건드리지 않음) |
고정 값: `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8787`. 그 밖의 튜닝 변수(`GPTDBA_COLLECT_*`, `GPTDBA_EMBEDDING_*` 등)는 `docs/STATUS.md`·결정 문서 참고, 필요하면 compose의 `environment`에 추가한다.

### 2.5 Traefik / Sablier / crowdsec
`compose.deploy.yaml`의 라벨이 라우터를 만든다: `Host(\`gptdba.devfor.link\`)`, 엔트리포인트 `web,websecure`, `tls=true`, 미들웨어 `crowdsec-bouncer@file,global-ratelimit@file,sablier-gptdba@file`, 서비스 포트 8787, `traefik.docker.network=traefik_default`, **`traefik.docker.allownonrunning=true`**. 마지막 라벨이 없으면 Sablier가 컨테이너를 내린 순간 Traefik이 라우터를 지워 404가 되고 아무도 컨테이너를 다시 깨우지 못한다.
- `sablier-gptdba@file`은 Traefik 동적 파일에 있어야 한다. Sablier 플러그인 미들웨어의 `group`은 컨테이너 라벨 `sablier.group=gptdba`와 같아야 하고, 컨테이너 라벨 `sablier.enable=true`가 있어야 대상이 된다. 세션 유지시간(`sessionDuration`)은 수집 작업 시간을 고려해 정한다(수집 중에도 요청이 없으면 컨테이너가 내려갈 수 있다. 중단된 수집은 다음 시작 때 정리되어 재실행 가능).
- Sablier의 dynamic 전략은 깨우는 동안 HTML 대기 페이지를 돌려준다. 헬스 확인은 JSON이 올 때까지 재시도한다(§4).
- 로그인 속도 제한은 프로세스 메모리라서 컨테이너가 재시작되면 초기화된다. crowdsec/global-ratelimit이 1차 방어다.
- 앱이 아니라 Traefik이 TLS를 끝내므로 앱 포트 8787은 `traefik_default`·`postgres_default` 밖으로 publish하지 않는다.

## 3. 마이그레이션 정책
- 순방향 전용(down 없음). 적용 전에 **반드시 덤프**(backup-restore §3).
- 기본(compose): `GPTDBA_MIGRATE_ON_START=true` — 컨테이너가 시작할 때마다 서버 전에 마이그레이션을 실행한다(이미 최신이면 `nothing to apply`). 실패하면 컨테이너가 죽고(재시작 반복) 로그에 `migration refused/failed`가 남는다. 앱 role이 스키마 소유자일 때의 단일 인스턴스 운영용.
- 최소 권한 대안: 런타임 role에는 스키마 변경 권한을 주지 않고 `GPTDBA_MIGRATE_ON_START=false`로 둔다. 새 스키마 버전이 든 릴리스는 배포 전(또는 첫 설치 때) 권한 있는 role로 1회 실행한다. 비밀번호가 든 `DATABASE_URL`은 명령줄이 아니라 env 파일(권한 600)로 넘긴다:
  ```bash
  docker run --rm --network postgres_default --env-file ./migrate.env -e GPTDBA_SCHEMA=gptdba \
    --entrypoint node gptdba-gptdba apps/server/dist/store/postgres/migrateCli.js     # migrate.env: DATABASE_URL=...(권한 있는 role)
  ```
  이 이미지는 배포(§4) 후에 존재하므로, 첫 설치에서는 먼저 한 번 `true`로 배포하거나 호스트에서 `docker compose -f compose.deploy.yaml build` 후 위 명령을 쓴다. 이후 앱 role로 전환한다(스키마 소유가 권한 있는 role이면 런타임 role에 테이블 DML `grant`가 필요).
- 서버는 스키마가 코드보다 뒤처지면 API를 503 `SCHEMA_OUTDATED`로 거부하고 `/health`에 `schema.ok=false`를 보인다.
- 배포 전 새 코드가 올리는 스키마 버전(`health.schema.expected`)과 현재(`current`)가 같은지 확인한다. 롤백 시 코드가 더 낮은 버전을 기대하면 스키마를 되돌릴 수 없으므로 덤프에서 복원해야 한다 — 이 때문에 마이그레이션이 든 릴리스는 덤프 후 배포한다.

## 4. 배포 흐름 (태그 → 배포)
1. `main`에 병합하고 테스트 통과를 확인한다.
2. (마이그레이션이 있으면 덤프) 태그를 푸시한다: `git tag v0.1.0 && git push origin v0.1.0`.
3. Forgejo `create` 웹훅 → Portainer 스택 웹훅 → Portainer가 **main HEAD**를 받아 호스트에서 이미지를 빌드하고 컨테이너를 교체한다. (태그 이름은 배포 트리거일 뿐이고, 배포되는 내용은 항상 `main`의 HEAD다. 태그를 main HEAD에 붙이는 것을 규칙으로 한다.)
4. 확인:
   ```bash
   curl -s -A deploy-check -H 'Accept: application/json' https://gptdba.devfor.link/api/v1/health
   ```
   `status: "ok"`, `schema.ok: true`, `version`이 `<package 버전>+<커밋 8자리>`이고 커밋이 배포한 것과 같은지 본다. Sablier가 대기 페이지를 주면 몇 초 뒤 다시 확인한다.
   - 주의 (v0.4.0에서 발생): 웹훅이 오면 Portainer가 재배포는 했지만 **이전 main 커밋**을 그대로 빌드한 적이 있다. 스택 `GitConfig.ConfigHash`가 6f1a40f로 남아 있었다. 그래서 스택 정보의 커밋을 먼저 확인한다.
     ```bash
     curl -s -H "X-API-Key: $PORTAINER_ACCESS_TOKEN" "$PORTAINER_URL/api/stacks/58" | jq -r .GitConfig.ConfigHash
     ```
     값이 main HEAD와 다르면 스택 웹훅(`POST $PORTAINER_URL/api/stacks/webhooks/<id>`)을 한 번 더 호출한다.
   - 현재 `version`은 `+unknown`으로 나온다. 빌드 컨텍스트에 `.git`이 없기 때문이다. 그래서 커밋 확인은 위의 `ConfigHash`로 하고, 마이그레이션이 있는 배포는 `schema.current`로도 확인한다.
5. 빌드 실패 시 Portainer의 스택 화면 로그에 나온다. 이전 컨테이너는 새 빌드가 성공해야 교체되므로 빌드 실패로는 서비스가 끊기지 않는다.
6. 확인할 것: 첫 배포에서 Portainer가 `build:`를 `docker compose up --build`로 실행하는지(Portainer 2.45). 안 되면 스택 편집 화면에서 "Re-pull image and redeploy" 또는 `docker compose build`를 호스트에서 한 번 실행한다.

### 롤백
- 코드만 되돌리는 경우: `main`에서 문제 커밋을 `git revert`하고 새 태그를 푸시한다(= 재배포).
- 급할 때: Portainer 스택 편집에서 reference를 이전 커밋/태그(`refs/tags/v0.0.9`)로 바꿔 Redeploy하고, 수습 후 main을 원래대로 돌려 둔다.
- 마이그레이션이 포함된 릴리스를 되돌릴 때는 코드만 되돌리면 스키마가 앞서가 있다. 호환되지 않으면 배포 전 덤프로 복원한다(backup-restore §4).

### 패스키 분실 복구 (GPTWEB-38)
패스키를 등록한 사용자는 패스키로만 로그인한다. 기기를 잃어버렸을 때:
1. **다른 시스템 관리자**가 웹 사용자 관리에서 그 사용자의 "패스키 모두 삭제"를 누른다(`DELETE /api/v1/admin/users/:uid/passkeys`). 그 사용자의 세션도 모두 끊긴다.
2. 사용자는 비밀번호로 로그인한다 → 패스키 등록 화면만 열린다 → 새 패스키를 등록한다. 비밀번호도 잊었다면 관리자가 먼저 재설정한다.
3. **시스템 관리자가 한 명뿐이고 그 사람이 기기를 잃었을 때**(관리자는 API로 자기 패스키를 지울 수 없다) 서버에서 CLI를 쓴다. 컨테이너 환경 변수(`DATABASE_URL`, `GPTDBA_SCHEMA`)를 그대로 쓴다:
   ```bash
   docker exec -it gptdba node apps/server/dist/cli/resetPasskeysCli.js --login admin
   # 개발 환경: npm run user:reset-passkeys -w @gptdba/server -- --login admin
   ```
   이후는 2번과 같다(비밀번호 로그인 → 재등록).
- 패스키를 모두 지운 직후 `GPTDBA_REQUIRE_PASSKEY=true`이면 그 계정은 등록 외에는 아무것도 할 수 없다. 이것이 의도한 동작이다.
- API 토큰은 이 정책의 영향을 받지 않는다(이미 발급된 토큰은 계속 동작). 토큰을 새로 발급하려면 패스키로 로그인해야 한다.

## 5. 모니터링
- `GET /api/v1/health` (인증 불필요): `status`, `db.connected`·확장 버전, `schema.{expected,current,ok}`, `collector`(`active`/`standby`), `version`. 컨테이너 HEALTHCHECK도 이 경로를 쓴다. 외부 모니터링(Uptime Kuma 등)은 `status == "ok"`를 본다. Sablier로 내려간 상태에서의 알람은 오탐이므로, 모니터링 요청이 컨테이너를 계속 깨우지 않게 주기를 길게 하거나 알람 대상에서 제외한다.
- 수집 상태: `GET /api/v1/connections/:cid/collections/:colId`(단계, 객체 수, 오류 코드), 웹 수집 화면. 대기(`standby`)인 인스턴스는 수집하지 않는다.
- 임베딩 실패: `GET /api/v1/connections/:cid/semantic`(상태·대기/실패 개수), 실패 재시도는 admin이 `POST /api/v1/connections/:cid/semantic/retry`.
- 로그: `docker logs gptdba`(JSON, 비밀번호·쿠키 마스킹). `LOG_LEVEL`로 조정.

## 6. 알려진 제약
- 정적 서빙의 `/api` 제외는 URL을 한 번 디코드·정규화한 경로로 판단한다(`/%61pi/x`, `/api%2fx`, `/./api/x`도 JSON 404). 라우터와 같이 대소문자를 구분하므로 `/API/x`는 API가 아니라 클라이언트 라우트(SPA)다. 잘못된 % 인코딩은 JSON 400.
- 단일 호스트·단일 인스턴스 전제(수집기는 advisory lease, 로그인 제한은 메모리).
- Oracle은 실서버 검증 전.
- 이미지 빌드는 호스트 CPU/메모리를 쓴다(`npm ci` + vite 빌드). 빌드 중에는 운영 컨테이너가 영향을 받을 수 있다.

## TLS (앱 DB)

- 운영은 `sslmode=verify-full`로 접속한다. 인증서 체인과 이름(`postgres`)을 모두 검증한다. CA는 `GPTDBA_DATABASE_SSL_CA`로 넘긴다.
- 로컬 개발에서는 `stage.devfor.link`가 인증서 SAN에 없다. 그래서 node-postgres를 libpq 호환 모드로 두고 이름 검증 없이 체인만 검증한다. 인증서는 `~/.config/gptdba/stage-postgres-ca.crt`에 저장해 두었다.
  `DATABASE_URL=postgres://…@stage.devfor.link:5432/gptdba?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=$HOME/.config/gptdba/stage-postgres-ca.crt`
  - `uselibpqcompat=true`가 없으면 node-postgres 8.x는 `verify-ca`를 `verify-full`로 취급한다. 그러면 이름이 맞지 않아 접속에 실패한다.
- `psql`·`pg_dump`에 이 URL을 그대로 주면 `invalid URI query parameter: "uselibpqcompat"` 오류가 난다. 그래서 그 파라미터를 빼고 쓴다: `psql "${DATABASE_URL/uselibpqcompat=true&/}"`. pg_dump·pg_restore 도구(`pgTools.ts`)에는 `sslmode`와 `sslrootcert`가 각각 `PGSSLMODE`와 `PGSSLROOTCERT`로 전달된다.

## 7. 감사 로그 (GPTWEB-31)
- 기록 대상·보관: 설계 `docs/decisions/gptweb-31-audit-log.md`. 시스템 관리자가 웹의 "감사 로그"(또는 `GET /api/v1/admin/audit`, CSV는 `/admin/audit/export`)에서 검색한다. API 토큰으로는 접근할 수 없다.
- 보존 기간은 `GPTDBA_AUDIT_RETENTION_DAYS`(§2.4). 정리는 DB 함수 `audit_purge()`만 할 수 있다.
- **append-only 한계(WORM 아님)**: `audit_log`의 UPDATE·DELETE·TRUNCATE는 DB 트리거가 막는다. 앱 role이 그 테이블의 소유자라서 **소유자는 트리거를 끄거나 지울 수 있다**(`ALTER TABLE … DISABLE TRIGGER`, `DROP TRIGGER`), 같은 role의 세션은 보존 정리용 스위치(`SET gptdba.audit_purge = 'on'`)를 켜고 DELETE할 수도 있다. 즉 앱 코드 버그·SQL 인젝션·실수에는 안전하지만, 앱 role 자체가 탈취된 경우나 DB 관리자에게는 변조를 막지 못한다. 완전한 불변 보관이 필요하면 (1) 감사 테이블을 별도 role 소유로 두고 앱 role에는 INSERT/SELECT와 `audit_purge` 실행 권한만 주거나, (2) 로그를 외부 수집기(SIEM)로 내보낸다. 해시 체인(위조 탐지)과 SIEM 전송은 아직 범위 밖이다.
- 쓰기는 best effort다. DB 오류가 나면 응답에는 영향이 없고 서버 로그에 `audit write failed`(error)만 남으며 그 묶음은 버려진다. 프로세스가 강제 종료되면 마지막 1초 이내의 기록은 잃을 수 있다(정상 종료 시에는 flush).
- 로그인 시도가 속도 제한(429)에 걸린 뒤의 요청은 기록하지 않는다(제한에 걸리기 전 실패 시도는 기록된다).
