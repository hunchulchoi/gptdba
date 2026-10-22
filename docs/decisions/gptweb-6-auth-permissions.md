# GPTWEB-6 로그인·연결별 권한·서버 비밀 저장

- 상태: 구현됨 (브랜치 `feat/gptweb-6-auth-permissions`)
- 근거: ADR GPTWEB-5 §3(포트)·§4.5~6(불변식)·§5(REST)·§8(기본값), GPTWEB-17 §2·§8.1, GPTWEB-36(오류 모델)
- 완료 기준: 권한 없는 프로필/객체 URL·API 직접 접근 차단, 비밀 마스킹 검증

## 1. 구성

| 계층 | 위치 | 내용 |
|---|---|---|
| 포트 (core) | `packages/core/src/ports/accessControl.ts`, `ports/secretVault.ts` | `AuthProvider`, `UserRepository`, `SessionStore`, `PermissionService`, `ConnectionRepository`, `ConnectionGrantRepository`, `SecretVault` |
| 구현 (core, 프레임워크 무관) | `security/passwordHash.ts`, `security/secretVault.ts`, `services/sessionService.ts`, `services/passwordAuthProvider.ts` | scrypt, AES-256-GCM 봉투, 세션 수명주기, 비밀번호 인증 |
| 기준 구현·계약 | `testing/inMemoryAccessControl.ts`, `testing/contracts/accessControlContract.ts` | 인메모리 참조 구현과 PG 구현이 같은 계약을 통과한다 |
| PG 저장소 | `apps/server/src/store/postgres/postgres{User,Session,Connection,Grant}*.ts`, `postgresPermissionService.ts` | 마이그레이션 변경 없음(v1 DDL 그대로) |
| HTTP | `apps/server/src/http/*`, `services/connectionService.ts` | Fastify 훅·라우트, CSRF, 쿠키, 속도 제한, 로그 마스킹 |
| CLI | `src/cli/userCreateCli.ts`, `src/cli/secretsRewrapCli.ts` | 최초 관리자 생성, 키 로테이션 |

새 마이그레이션 없음: `users`, `sessions`, `connections`, `connection_secrets`, `connection_permissions`가 v1에 이미 있다.

## 2. 오류 모델

| 코드 | HTTP | 의미 |
|---|---|---|
| `UNAUTHENTICATED` | 401 | 세션 없음/만료/폐기/비활성 사용자, 로그인 실패(`Invalid login or password`) |
| `FORBIDDEN` | 403 | 로그인했고 해당 연결에 접근 권한은 있으나 필요한 단계가 부족, 또는 교차 출처 요청 |
| `NOT_FOUND` | 404 | 대상이 없거나 **접근 권한이 전혀 없음**(구분 불가) |
| `PERMISSION_DENIED` | 403 | 원본 DB 계정의 권한 부족(GPTWEB-36). `FORBIDDEN`과 다른 코드 |
| `CONFLICT` | 409 | 중복 로그인, 활성 연결 이름 중복 |
| `INVALID_ARGUMENT` | 422 | 존재하지 않는 사용자에게 권한 부여 등 의미 오류 |
| `RATE_LIMITED` | 429 | 로그인 시도 제한(`Retry-After` 헤더) |
| `BAD_REQUEST` | 400 | JSON 스키마 검증 실패 |

모든 오류 본문은 `{ code, message }`. 메시지는 고정 문구다.

## 3. 404 대 403 (결정)

- 연결에 대한 권한이 **전혀 없으면 404** `Connection not found`. 없는 연결과 본문이 완전히 같다(id를 메시지에 넣지 않는다). 존재 여부를 추측할 수 없다.
- 읽기 권한은 있으나 **필요한 단계가 부족하면 403** `FORBIDDEN`. 사용자는 이미 연결의 존재를 아므로 숨길 이유가 없고, UI가 "권한 없음"을 구분해 보여 줄 수 있다.
- 미리보기 권한(`preview`)이 없는 read 사용자도 403이다.
- 아카이브된 연결은 시스템 관리자 외에는 404.
- 인가는 `onRequest` 훅에서 **본문 검증보다 먼저** 일어난다. 낯선 사용자가 잘못된 본문을 보내도 400이 아니라 404를 받는다(검증 오류로 존재가 드러나지 않음).
- `config.access`가 없는 `/api/v1/connections/:cid/...` 라우트는 등록 시점에 예외로 거부한다(fail closed). `app.accessRoutes`가 등록된 라우트와 필요 권한 표를 노출하며, 테스트가 이 표의 모든 라우트를 낯선 사용자로 호출한다.
- 서비스 계층(`ConnectionService`)이 같은 검사를 다시 한다(ADR §4.6 이중 검사).

## 4. 권한 모델

- 단계: `read < collect < edit < admin`. 연결 단위(`connection_permissions`).
- `can_preview`는 단계와 **독립**이다. admin이어도 플래그가 없으면 미리보기 불가(스스로 켤 수는 있다(권한 변경은 admin의 몫이며 감사 로그는 후속)). read + preview 조합이 가능하다.
- 시스템 관리자(`users.is_system_admin`)는 모든 연결에서 admin + preview. 아카이브된 연결도 볼 수 있다(영구 삭제를 위해).
- 비활성(`disabled_at`) 사용자는 모든 권한이 사라진다. 판정은 캐시 없이 매 요청 DB 기준이다.
- 연결 생성은 **시스템 관리자만**(보수적 기본값). 연결 정의·비밀번호 변경(`PATCH`)과 권한 관리는 연결 `admin`. 아카이브(`DELETE`)와 영구 삭제(`DELETE ?hard=true`)는 시스템 관리자만(GPTWEB-37 §1로 정정). `GET /connections?includeArchived=true`는 시스템 관리자만(그 외 403), 항목의 `archivedAt`으로 보관 여부를 구분한다.
- `PermissionService.listAccessibleConnectionIds(userId)`가 검색의 신뢰된 `SearchScope`다. 아카이브·비활성은 제외한다.
- 라우트별 필요 권한: `GET /connections/:cid` read, `PATCH`/`GET|PUT .../permissions` admin, `DELETE`는 admin 확인 후 시스템 관리자 필수, `.../objects/:oid/preview` preview(현재 501 스텁, GPTWEB-9/14에서 구현).
- `PUT .../permissions`는 권한 집합 전체를 한 트랜잭션으로 교체한다. 마지막 admin을 스스로 제거해도 막지 않는다(시스템 관리자가 복구).

## 5. 비밀번호 해시

- `node:crypto` scrypt, 네이티브 의존성 없음. 형식 `$scrypt$ln=16,r=8,p=1$<salt>$<hash>`(PHC, 패딩 없는 base64). DDL 검사(`password_hash like '$%'`)와 호환.
- 기본 `ln=16`(N=65536, 메모리 64MiB), `r=8`, `p=1`, salt 16바이트, 출력 32바이트. OWASP 권고(N=2^17,r=8,p=1)보다 한 단계 낮다. 이유: scrypt는 libuv 스레드풀(기본 4)에서 돌아 동시 로그인 시 메모리가 `4 × 64MiB`로 제한되고, 로그인은 속도 제한이 걸려 있다. 필요하면 코드(`DEFAULT_SCRYPT_PARAMS`)에서 올린다.
- 검증은 `timingSafeEqual`. 저장된 해시의 매개변수에 상한(`ln ≤ 20`, `r ≤ 16`, `p ≤ 4`)을 두어 변조된 해시가 메모리를 소모하지 못하게 한다. **출력 길이는 정확히 32바이트여야 한다**(scrypt 출력은 접두사 안정적이라 잘린 해시가 통과하는 것을 테스트가 잡았다). 정규 base64가 아닌 값도 거부.
- 존재하지 않는 사용자·비활성·비밀번호 없는 사용자도 가짜 해시로 같은 비용을 들인다(타이밍 열거 완화).
- 로그인 성공 시 저장된 매개변수가 현재 설정과 다르면 새 해시로 교체한다(rehash).
- 최소 길이 12자는 CLI에서 강제한다. 비밀번호 정책 일반(복잡도·유출 목록)은 후속.

## 6. 세션·쿠키

- 토큰: 32바이트 난수(base64url 43자). DB(`sessions.token_hash`)에는 SHA-256만 저장한다. 원문은 쿠키에만 있다.
- 쿠키: `HttpOnly; SameSite=Lax; Path=/; Max-Age=<절대 만료>`, `Secure`(기본 켜짐, `GPTDBA_COOKIE_SECURE=false`로 로컬 http 개발에서만 끔; production에서는 거부). Secure일 때 이름은 `__Host-gptdba_session`(Domain 없음·Path=/ 강제), 아니면 `gptdba_session`.
- 만료: 유휴 8시간(`GPTDBA_SESSION_IDLE_MINUTES`), 절대 7일(`GPTDBA_SESSION_ABSOLUTE_HOURS`). `last_seen_at`은 60초에 한 번만 갱신(쓰기 부하 제한).
- 로그아웃은 세션을 폐기(`revoked_at`)하고 쿠키를 지운다. 새 로그인은 브라우저가 보낸 이전 세션을 폐기한다(세션 고정 방지).
- 비활성 사용자는 로그인할 수 없고, 기존 세션도 다음 요청에서 401. 사용자별 전체 폐기: `SessionService.revokeAllForUser`.
- 만료 세션 정리(`SessionStore.deleteExpired`)는 포트에 있으나 주기 실행은 후속(정리 잡 GPTWEB-17 보존 정책과 같이).

## 7. CSRF

- 쿠키 세션이므로 상태 변경 메서드(POST/PUT/PATCH/DELETE)는 **같은 출처 확인**을 통과해야 한다(`/api/*` 전체, 로그인 포함 = login CSRF 방지).
  1. `Sec-Fetch-Site`가 있으면 `same-origin`이어야 한다(`same-site`·`cross-site`·`none` 거부).
  2. `Origin`이 있어야 하고 `GPTDBA_ALLOWED_ORIGINS`(쉼표 목록)에 정확히 일치해야 한다. `null`·접미사 우회 거부.
  3. 둘 다 없으면 거부. 브라우저는 교차 사이트 변경 요청에 항상 Origin을 붙이므로 정상 웹 클라이언트는 영향 없다. 쿠키 없이 토큰을 쓰는 향후 IDE 클라이언트는 별도 인증 경로로 다룬다.
- GET/HEAD/OPTIONS는 상태를 바꾸지 않으므로 검사하지 않는다(모든 쓰기 라우트는 POST/PUT/PATCH/DELETE).
- 기본 허용 출처는 개발용 `http://localhost:5173`, `http://127.0.0.1:5173`. production은 `GPTDBA_ALLOWED_ORIGINS` 미설정 시 시작을 거부한다.
- `SameSite=Lax`와 JSON 전용 본문(Fastify는 `text/plain` 등을 415로 거부)이 이중 방어.

## 8. 로그인 속도 제한

- 메모리 기반(프로세스 단위): **IP+로그인** 키는 15분 창에서 5회 실패 시 차단, **IP** 키는 같은 창에서 30회 실패 시 차단. 차단 중에는 올바른 비밀번호도 429. 성공하면 IP+로그인 카운터를 초기화.
- 존재하지 않는 로그인도 똑같이 센다(응답으로 사용자 존재를 알 수 없다). 키 수는 상한(1만)이 있다.
- 실패 응답은 항상 `401 Invalid login or password`(없는 사용자·틀린 비밀번호·비활성 동일).
- 한계: 인스턴스가 여러 개면 카운터가 공유되지 않는다. 다중 인스턴스 배포 시 DB/Redis 기반으로 교체(포트화는 후속). 역방향 프록시 뒤라면 `GPTDBA_TRUST_PROXY=true`로 `X-Forwarded-For`를 신뢰해야 클라이언트 IP로 제한된다(신뢰 가능한 프록시일 때만).

## 9. 비밀 저장(SecretVault)

- 봉투 암호화: 연결마다 새 DEK(32B)로 `{"password": ...}`를 AES-256-GCM 암호화, DEK는 KEK(마스터 키)로 AES-256-GCM 래핑. `connection_secrets`의 `kek_id`, `wrapped_dek`(nonce‖암호문‖태그, 60B), `nonce`, `ciphertext`, `auth_tag`에 그대로 저장한다. 평문 컬럼 없음.
- **AAD = `gptdba:connection:<connection_id>`**(본문·DEK 래핑 모두). 한 연결의 봉투를 다른 연결 행으로 옮기면 복호화가 실패한다(테스트: PG에서 행 복사 후 실패 확인).
- 비밀번호는 쓰기 전용: `POST`/`PATCH`만 받고 응답에는 `hasPassword`만 있다. 응답은 Fastify 응답 스키마로 필드를 화이트리스트한다(실수로 `password`가 객체에 들어가도 직렬화에서 빠진다). 복호화는 서버 내부 `ConnectionRepository.openPassword`(수집·연결 테스트용)만 한다.
- 오류(`SecretVaultError`)의 메시지는 고정이다. 평문·키 값을 담지 않는다. 사유(`unknown_kek`/`corrupt`)는 필드로만.
- `username`은 평문(GPTWEB-17 §8.1).

### 키 설정

| 변수 | 의미 |
|---|---|
| `GPTDBA_MASTER_KEY` | 현재 키. 32바이트 난수의 base64 (`openssl rand -base64 32`) |
| `GPTDBA_MASTER_KEY_ID` | 현재 키의 id(`A-Za-z0-9._-`, 64자 이하). `GPTDBA_MASTER_KEY`만 있으면 기본 `default` |
| `GPTDBA_MASTER_KEYS` | 선택. JSON `{"<id>": "<base64 key>", ...}`: 복호화에만 쓰이는 이전 키(또는 전체 키링) |

- 키가 없거나 형식이 틀리면 **서버가 시작하지 않는다**(`main.ts`가 DB 접속 전에 확인). 오류 메시지는 변수 이름만 말하고 값을 출력하지 않는다.
- 키는 DB와 다른 곳(비밀 관리자·배포 환경 변수)에 둔다. `.env`는 개발용이며 커밋 금지.

### 로테이션 런북

1. 새 키 생성: `openssl rand -base64 32`.
2. 새 키를 현재로, 이전 키를 키링에 유지해 배포:
   `GPTDBA_MASTER_KEY=<new> GPTDBA_MASTER_KEY_ID=2026-11 GPTDBA_MASTER_KEYS='{"2026-10":"<old>"}'`.
   이 시점부터 새로 저장하는 비밀은 새 키로 봉인되고 기존 비밀은 이전 키로 계속 열린다.
3. 기존 비밀을 새 키로 재래핑: `npm run secrets:rewrap -w @gptdba/server` (DEK만 다시 감싼다. 암호문은 그대로. 반복 실행해도 안전하고 서버 가동 중에도 된다). 실패한 행(이전 키가 키링에 없거나 손상)은 id를 출력하고 종료 코드 1.
4. 확인: `select kek_id, count(*) from gptdba.connection_secrets group by 1`이 새 id 하나만 보여야 한다.
5. `GPTDBA_MASTER_KEYS`에서 이전 키를 제거하고 재배포. 이전 키로 봉인된 행이 남아 있으면 해당 연결의 비밀번호를 열 수 없으므로 4번을 반드시 확인한다.
6. 키 유출 의심 시 같은 절차 + 해당 연결 비밀번호 자체를 원본 DB에서 교체(키 유출은 DB 덤프와 함께일 때만 의미가 있으나, 비밀번호 교체가 근본 대응).

## 10. 로그 마스킹

- Fastify 로거는 요청을 `method + path`(쿼리 없음)만 기록한다. 헤더·본문은 기록하지 않는다. 그 위에 pino `redact`를 이중 방어로 건다(`password`, `*.password`, `req.body.password`, `*.headers.cookie|authorization`, `set-cookie`).
- 오류 핸들러는 5xx에서 `err` 객체나 메시지를 로깅하지 않고 이름·코드·(마스킹된) 진단만 남긴다.
- 로그인 실패는 IP만, 성공은 userId만 기록한다(로그인 이름은 비밀번호를 잘못 입력한 필드일 수 있어 남기지 않는다).
- 테스트가 로그를 캡처해 생성/수정/검증 실패/409/403/로그인 실패 요청에 대해 비밀번호와 세션 토큰이 없음을 검사한다.

## 11. 부트스트랩·운영 명령

```bash
# 최초 관리자. 비밀번호는 인자로 받지 않는다(TTY 프롬프트 또는 stdin)
npm run user:create -w @gptdba/server -- --login admin --system-admin
printf '%s' "$ADMIN_PASSWORD" | npm run user:create -w @gptdba/server -- --login admin --system-admin
npm run secrets:rewrap -w @gptdba/server
```

`--password`는 거부한다(셸 기록·프로세스 목록 노출). 필요한 환경 변수: `DATABASE_URL`, `GPTDBA_MASTER_KEY*`(rewrap), `GPTDBA_SCHEMA`(선택).

## 12. 후속(이번 범위 아님)

- OIDC/SSO: `AuthProvider` 구현 추가로 붙인다. `users.password_hash`가 null인 IdP 전용 사용자는 이미 모델에 있다.
- 팀·그룹 권한(사용자 단위 grant만 있다), 연결 소유자 개념, 사용자 관리 API/화면(생성은 CLI만), 비밀번호 변경·재설정 흐름.
- 다중 인스턴스용 공유 속도 제한, 만료 세션 정리 잡, 감사 로그(권한 변경·로그인·미리보기 조회; GPTWEB-31).
- 외부 KMS/Vault `SecretVault` 구현(포트는 준비됨).
- `/connections/:cid/test`, 수집, 객체 API: 같은 `config.access` 규칙으로 추가한다.
- API 토큰(IDE 클라이언트용 비쿠키 인증)과 그에 맞는 CSRF 예외.

## 13. 테스트 요약

- core: 해시(변조·잘림·상한), 봉투(왕복·변조 4필드·AAD 바꿔치기·미지의 kek·로테이션·키링 파싱), 세션 서비스(유휴·절대·throttle·폐기·비활성), 인증 공급자(rehash), 접근 제어 **계약**(사용자·세션·연결·권한·grant).
- server: 같은 계약을 PG에 실행, PG 비밀 행 검사·`rewrapAll`, HTTP(인메모리 + PG) 인증·CSRF·속도 제한·쿠키·권한 404/403·preview 분리·비밀 로그/응답 스캔, CLI, 설정.
- PG 테스트는 `GPTDBA_TEST_DATABASE_URL`이 있을 때만 임시 스키마 `gptdba_test_<rand>`에서 실행하고 지운다.

## 보안 리뷰 반영 (codex, 2026-10-22)
- **로그인 경합**: 비밀번호 검증 전에 시도를 먼저 예약(`reserve`)하고 성공 시 환불. scrypt 동시 실행은 세마포어(`maxConcurrentHashes`, 기본 4)로 제한, 2초 대기 초과 시 429.
- **연결 id 정규화**: `canonicalUuid`로 HTTP 경계·저장소·vault 모두 소문자 정식 uuid 사용(AAD 불일치로 복호화 불가해지는 문제 방지).
- **키 교체**: `rewrapAll`은 잠긴 행을 재시도하며 `{rewrapped, failed, remaining}` 반환. CLI는 `remaining`/`failed`가 있으면 exit 1.
- **계정 비활성화**: 같은 트랜잭션에서 그 사용자의 세션 전부 폐기. 재활성화해도 옛 세션은 살아나지 않음.
- **비밀번호 변경**: `changePassword`는 세션 전부 폐기(호출자 세션만 선택적으로 유지), `rehashOnLogin`은 세션 유지 + 검증한 해시일 때만 교체(동시 변경 덮어쓰기 방지). 비밀번호 변경 HTTP 엔드포인트는 아직 없음.
