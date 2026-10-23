# GPTWEB-38 패스키(WebAuthn) 로그인

- 상태: 구현됨 (브랜치 `feat/gptweb-38-passkey`)
- 요구사항(사용자 확정, 2026-10-23)
  1. 비밀번호로 처음 로그인했는데 패스키가 없으면, 패스키 등록 외에는 아무것도 할 수 없다. 서버에서 강제한다.
  2. 패스키가 없는 PC에서는 휴대폰으로 등록·로그인한다(QR, cross-device/hybrid).
  3. 패스키를 등록한 사용자는 패스키로만 로그인한다. 그 사용자의 비밀번호 로그인은 거부된다.
- 라이브러리: `@simplewebauthn/server` 14.0.3, `@simplewebauthn/browser` 14.0.0 (둘 다 MIT, 정확한 버전으로 고정)

## 1. 데이터 (migration 0005)

- `webauthn_credentials`

  | 열 | 내용 |
  |---|---|
  | `id` uuid | |
  | `user_id` | `users`를 참조, 사용자를 지우면 같이 지운다(`cascade`) |
  | `credential_id` bytea | 유일 |
  | `public_key` bytea | |
  | `counter` bigint | |
  | `transports text[]` | |
  | `device_type` | `singleDevice`/`multiDevice` |
  | `backed_up` bool | |
  | `name` | 사용자가 붙인 이름. 기본값은 "패스키 1" 식 |
  | `aaguid` | |
  | `created_at`, `last_used_at` | |

  - 사용자당 최대 10개.
- `webauthn_challenges`: challenge 해시, 목적(`register`/`login`), `user_id`(등록일 때만), `expires_at`(5분), `used_at`.
  - 한 번만 쓸 수 있다.
  - 서버 저장소에 두므로 여러 인스턴스에서도 안전하다.
  - 만료된 것은 정리한다.
- `sessions`에 `auth_method text`(`password`/`passkey`)를 추가한다.

## 2. 흐름

**등록** (로그인된 세션에서만)
- `POST /auth/passkeys/register/options`
  - `rpID`는 설정값이다.
  - `userID`는 사용자 uuid 바이트, `userName`은 login이다.
  - 이미 등록된 자격증명은 `excludeCredentials`로 넣는다.
  - `authenticatorSelection`: `residentKey: required`, `userVerification: required`.
  - 인증기 종류는 제한하지 않는다. 그래야 휴대폰 QR(hybrid)이 뜬다.
  - `hints`는 넣지 않는다.
  - `attestation: none`.
- `POST /auth/passkeys/register/verify { response, name? }`
  - 검증하면서 origin을 `GPTDBA_ALLOWED_ORIGINS`와 대조하고, RP ID와 사용자 검증(UV)을 확인한다.
  - 저장한 뒤에는 이 세션을 `passkey` 등급으로 올린다.
  - 같은 사용자의 다른 비밀번호 세션은 모두 폐기한다. 등록 전에 이미 퍼져 있던 세션을 정리하기 위해서다.

**로그인** (공개 경로)
- `POST /auth/passkeys/login/options`
  - 계정 이름 없이 discoverable 방식으로 한다(`allowCredentials` 비움).
  - `userVerification: required`.
  - 로그인 화면은 브라우저 자동완성으로 고르는 conditional UI(`useBrowserAutofill`)와 "패스키로 로그인" 버튼을 함께 쓴다.
- `POST /auth/passkeys/login/verify { response }`
  - 자격증명을 찾고, 서명을 검증하고, counter를 확인한다. counter가 뒤로 가면 거부하는데, 0이면 동기화 패스키이므로 허용한다.
  - 비활성 사용자는 401이다.
  - 통과하면 세션을 발급한다(`auth_method = passkey`).
  - 로그인 시도 제한(IP 기준)은 비밀번호 로그인과 같은 제한기를 쓴다.

**비밀번호 로그인 변경**
- 자격증명이 1개 이상인 사용자가 비밀번호로 로그인하면 401 `PASSKEY_REQUIRED`다.
  - 비밀번호가 맞는지는 알려 주지 않는다. 비밀번호가 틀렸을 때와 같은 시간과 같은 응답을 쓴다.
  - 화면에는 "이 계정은 패스키로만 로그인할 수 있습니다"라고 안내한다. 이 안내는 계정이 있다는 사실을 드러낼 수 있다. 그래서 비밀번호를 검증한 뒤에만, 즉 맞을 때만 이 코드로 응답한다.
- 패스키가 없는 사용자가 비밀번호로 로그인하면, `GPTDBA_REQUIRE_PASSKEY=true`(운영)일 때 `enrollment` 세션이 된다.
  - 이 세션으로는 등록 API, `GET /auth/me`, 로그아웃만 쓸 수 있다.
  - 그 밖의 `/api` 요청은 403 `PASSKEY_ENROLLMENT_REQUIRED`다.
  - `GET /auth/me`는 `passkeyEnrollmentRequired: true`를 알려 준다.

## 3. 관리·복구

- 본인
  - 계정 화면에서 패스키 목록을 보고, 이름을 바꾸고, 추가할 수 있다.
  - 삭제할 수 있지만 마지막 1개는 지울 수 없다(409 `LAST_PASSKEY`).
- 관리자
  - 사용자 관리 화면에서 그 사용자의 패스키 목록을 보고 삭제할 수 있다. 마지막 것도 지울 수 있는데, 이것이 분실 시 복구 절차다.
  - 패스키를 모두 지우면 그 사용자의 세션도 모두 끊는다.
  - 다음 로그인은 비밀번호 → `enrollment` 세션 → 재등록 순서다. 필요하면 관리자가 비밀번호도 재설정한다.
- 시스템 관리자 본인의 마지막 패스키는 다른 관리자만 지울 수 있다. 관리자가 혼자라면 CLI `user:reset-passkeys --login <id>`로 복구한다.
- API 토큰: 토큰 인증은 이 정책의 영향을 받지 않는다.
  - 토큰을 발급하려면 `passkey` 등급 세션이 필요하다. 요구가 꺼져 있으면 아무 세션이나 된다.
  - `enrollment` 세션으로는 토큰을 만들 수 없다.

## 4. 설정

| 변수 | 기본 | 설명 |
|---|---|---|
| `GPTDBA_REQUIRE_PASSKEY` | `false` | `true`면 패스키 없는 사용자의 비밀번호 로그인이 `enrollment` 세션이 된다. 운영에서는 `true` |
| `GPTDBA_WEBAUTHN_RP_ID` | `GPTDBA_ALLOWED_ORIGINS` 첫 항목의 host | 운영은 `gptdba.devfor.link` |
| `GPTDBA_WEBAUTHN_RP_NAME` | `GPTDBA` | |

- WebAuthn은 보안 컨텍스트에서만 동작한다. https, 또는 localhost만 된다.
- 개발 환경에서는 `localhost`를 RP ID로 쓴다.

## 5. 웹

- 로그인 화면
  - "패스키로 로그인" 버튼을 둔다. 브라우저가 지원하면 자동완성(conditional UI)도 켠다.
  - 비밀번호 폼은 그대로 둔다.
  - `PASSKEY_REQUIRED` 응답이 오면 안내와 함께 패스키 버튼을 강조한다.
- 등록 강제 화면
  - `/auth/me`가 `passkeyEnrollmentRequired`를 알려 주면, 앱의 모든 경로가 "패스키 등록" 화면으로 바뀐다.
  - 설명: "이 PC에 패스키가 없으면 브라우저 창에서 '휴대폰 또는 태블릿 사용'을 골라 QR을 찍으세요."
  - 등록 버튼과 로그아웃만 있다.
  - 등록에 성공하면 원래 화면으로 돌아간다.
- 계정 화면: "패스키" 절에 목록, 이름 변경, 추가, 삭제(마지막은 비활성)를 둔다.
- 관리자 사용자 화면: 사용자별 패스키 수와 "패스키 모두 삭제"(확인 대화상자)를 둔다.
- 지원하지 않는 브라우저(`browserSupportsWebAuthn()`가 false)에는 안내를 띄운다.

## 6. 테스트

- 서버
  - 소프트웨어 인증기로 실제 서명을 만든다(테스트 지원 코드에 P-256 키로 attestation `none`과 assertion을 만드는 작은 가상 인증기를 둔다).
  - 등록·로그인·counter 역행·challenge 재사용·만료·다른 origin·다른 RP ID·UV 없음·비활성 사용자.
  - `PASSKEY_REQUIRED`, `enrollment` 제한(모든 라우트 열거 테스트), 마지막 패스키, 관리자 삭제 → 세션 폐기.
- 웹: 컴포넌트 테스트에서 `navigator.credentials`를 모킹한다.
- E2E: Playwright Chrome의 CDP `WebAuthn.addVirtualAuthenticator`로 실제 브라우저에서 등록 → 로그아웃 → 패스키 로그인 → 비밀번호 거부 → 관리자 삭제 → 재등록 흐름을 확인한다.
- 기존 E2E와 테스트는 `GPTDBA_REQUIRE_PASSKEY`가 꺼진 기본값으로 둔다.

## 7. 구현 메모

서버 구현(`apps/server`)과 `packages/core`의 포트. 웹은 별도 작업.

### 구조
- `packages/core`는 라이브러리 없이 포트와 오류 타입만 둔다: `ports/passkeys.ts`(`PasskeyStore`, `WebAuthnChallengeStore`), `SessionStore.promoteToPasskey`, `SessionRecord.authMethod`, 오류 `LAST_PASSKEY` `PASSKEY_LIMIT` `PASSKEY_REQUIRED` `PASSKEY_ENROLLMENT_REQUIRED` `PASSKEY_SESSION_REQUIRED` `PASSKEY_VERIFICATION_FAILED`. 메모리 구현과 공용 계약 테스트(`describePasskeyContract`)도 core에 있고 PostgreSQL 구현(`postgresPasskeyStore.ts`)이 같은 계약을 통과한다.
- WebAuthn 프로토콜은 `apps/server/src/services/passkeyService.ts`에서만 `@simplewebauthn/server@14.0.3`(정확한 버전)로 처리한다. 라우트는 `http/passkeyRoutes.ts`, 정책(등록 전용 세션 차단)은 `http/authRoutes.ts`의 `onRequest` 훅이다.
- migration `0005_passkeys.sql`: `webauthn_credentials`, `webauthn_challenges`, `sessions.auth_method`(기존 세션은 `password`).

### 보안 결정
1. **등록 전용 세션은 허용 목록으로만 연다.** 훅이 라우트 템플릿(`METHOD /api/v1/...`)을 `ENROLLMENT_ROUTES` 5개(등록 options/verify, `GET`·`HEAD /auth/me`, 로그아웃)와 대조하고, 없으면 403 `PASSKEY_ENROLLMENT_REQUIRED`다. 알 수 없는 경로·메서드도 403이다. 연결 권한 검사와 본문 검증보다 먼저 실행된다. 테스트가 `app.apiRoutes`의 모든 라우트를 열거해 확인한다.
2. **등록 전용 세션은 `/auth/me`에서 연결 목록도 받지 못한다**(`connections: []`).
3. **비밀번호 세션인데 패스키가 이미 있으면 세션을 끊는다**(401, 세션 폐기). 등록 시점에 다른 비밀번호 세션을 모두 폐기하지만, 로그인과 등록이 겹친 경합을 막는 이중 안전장치다. 비밀번호 세션만 요청마다 패스키 개수를 조회한다. 패스키 세션은 조회가 없다.
4. **`PASSKEY_REQUIRED`는 비밀번호가 맞을 때만.** scrypt 검증(같은 `hashGate`·제한기)을 거친 뒤에만 답한다. 틀린 비밀번호나 없는 계정은 이전과 똑같은 401 `UNAUTHENTICATED`다. 이 응답은 시도 횟수를 되돌리지 않는다(성공으로 치지 않는다).
5. **등록은 같은 세션을 `passkey` 등급으로 올리고**(토큰 재발급 없음) 같은 사용자의 다른 `password` 세션을 한 트랜잭션에서 폐기한다. 다른 `passkey` 세션은 건드리지 않는다.
6. **challenge**: 서버가 만든 값의 SHA-256만 저장한다. 목적(`register`/`login`)과, 등록일 때 사용자에 묶이고, 한 번만 소비되며(원자적 `update … where used_at is null and expires_at > now`) 5분 뒤 만료된다. 검증이 실패해도 이미 소비되므로 같은 options로 재시도할 수 없다. 만료된 행은 새 challenge를 저장할 때마다 지운다. 사용자·목적이 맞지 않는 시도는 challenge를 소모시키지 못한다(조건에 사용자가 들어 있다).
7. **검증 인자**: `requireUserVerification: true`, `requireUserPresence: true`, 기대 origin은 `GPTDBA_ALLOWED_ORIGINS` 전체, RP ID는 설정값 하나, 알고리즘은 ES256/EdDSA/RS256으로 옵션과 검증에 같게 고정한다. attestation은 `none`.
8. **인증기 종류를 제한하지 않는다.** `authenticatorAttachment`·`hints`를 보내지 않아 휴대폰 QR(hybrid)이 뜬다. `residentKey: required`, `userVerification: required`.
9. **counter**: 저장된 값과 `compare-and-set`(`update … where counter = $기대값`)으로 갱신한다. 라이브러리가 뒤로 간 값·같은 값(둘 다 0인 경우만 예외)을 거부하고, 동시에 같은 counter를 쓴 두 요청 중 하나만 통과한다. 동기화 패스키(항상 0)는 반복 로그인이 된다.
10. **로그인 실패 응답은 하나다**: 알 수 없는 credential, 잘못된 서명, origin·RP ID·UV·challenge 불일치, 만료, counter 역행, 비활성 사용자, `userHandle` 불일치가 모두 같은 401 `UNAUTHENTICATED`("Passkey login failed")다. 어느 단계에서 실패했는지 알려 주지 않는다. 비활성 사용자는 counter도 갱신하지 않는다. 등록 검증 실패는 400 `PASSKEY_VERIFICATION_FAILED`(고정 문구).
11. **속도 제한**: 로그인 검증은 IP별(`maxFailures × 6`, 비밀번호 로그인의 IP 제한기와 같은 클래스·값, 예산은 따로)로 시도 전에 예약하고 성공하면 돌려준다. challenge 발급(options)은 IP별/사용자별로 `maxFailures × 40`까지다(행을 만드는 호출이라 별도 상한). 스키마 검증에 걸린 요청은 세지 않는다.
12. **입력 검증**: 브라우저 JSON은 필드·길이를 JSON schema로 제한한 뒤 서비스가 암호학적으로 검증한다. 라이브러리 오류 문구는 응답에 쓰지 않는다. 서버 로그에는 `kind`와 짧은 사유(최대 200자, 클라이언트가 보낸 origin·RP 해시만 담김)를 `warn`으로 남기고, challenge·credential id·서명은 남기지 않는다(테스트로 확인).
13. **관리자 복구**: 관리자는 자기 계정의 패스키를 관리자 경로로 지울 수 없다(패스키가 1개 이상이면 409 `LAST_PASSKEY`, 0개면 아무 일도 없이 204). 다른 관리자 또는 CLI `user:reset-passkeys --login <id>`(패스키 삭제 + 세션 폐기)만 가능하다. 관리자 삭제는 항상 그 사용자의 세션을 모두 끊는다. 비관리자는 403, 없는 사용자는 404.
14. **본인 삭제**: 마지막 1개는 DB 트랜잭션(사용자 행 잠금)으로 막는다(409 `LAST_PASSKEY`). 동시에 마지막 두 개를 지우려 해도 하나는 남는다. 사용자당 최대 10개도 같은 잠금으로 막는다.
15. **API 토큰**: 읽기는 정책 영향을 받지 않는다(Bearer 경로는 등록 전용 훅을 타지 않고 `bearerMayCall`이 패스키 라우트를 막는다). 토큰 발급(`POST /me/tokens`)은 `GPTDBA_REQUIRE_PASSKEY`가 켜져 있으면 `passkey` 세션만 가능하다(훅이 등록 전용 세션을 이미 막고, 라우트에도 명시적 검사 `PASSKEY_SESSION_REQUIRED`가 있다). 꺼져 있으면 아무 세션이나 된다. 토큰으로 본 `/auth/me`는 `authMethod: "password"`, `passkeyEnrollmentRequired: false`를 돌려준다(토큰은 로그인이 아니다).
16. **한계(의도)**: 비밀번호만 아는 공격자는, 아직 패스키가 없는 계정에 자기 패스키를 먼저 등록할 수 있다(첫 등록은 비밀번호를 신뢰한다). 관리자가 첫 로그인 전에 사용자에게 알려 주는 운영 절차로 줄인다.

### 세션 수명은 패스키에 묶는다 (리뷰 반영)
- 문제: 패스키 로그인이 `verifyLogin`(counter 갱신)을 통과한 직후, 관리자 초기화가 패스키를 지우고 현재 세션을 모두 폐기하면, 그 뒤에 `startSession`이 발급한 새 세션이 초기화를 넘어 살아남았다.
- 수정: `sessions.passkey_credential_id uuid null references webauthn_credentials(id) on delete cascade`(migration `0005` 직접 수정, 미배포). 패스키 로그인은 사용한 패스키로, 등록 시 승격(`promoteToPasskey`)은 새 패스키로 세션을 묶는다. 이미 패스키가 묶인 세션은 다른 패스키를 등록해도 처음 연결을 유지한다(`coalesce`).
- 패스키를 지우면(본인 삭제, 관리자 전체 삭제, CLI `user:reset-passkeys`) 그 패스키로 만든 세션 행이 정확히 함께 지워진다. 이미 지워진 패스키에 세션을 발급하면 FK 위반이고, `mapPgError`가 `UnauthenticatedError("Passkey login failed")`로 바꿔 로그인은 다른 실패와 같은 401이다(쿠키 없음, 시도 횟수는 되돌리지 않는다: 환급은 세션 발급 성공 뒤).
- 의도된 부작용: 여러 개 중 하나를 본인이 지우면 그 패스키로 만든 세션은 끝난다(지운 자격증명이 살아 있는 세션을 남기지 않는다). 다른 패스키로 만든 세션과 비밀번호 세션은 영향이 없다. 지우는 요청을 보낸 세션이 그 패스키로 만든 것이면 그 세션도 끝난다.
- 메모리 구현: `InMemorySessionStore.bindPasskeys(InMemoryPasskeyStore)`가 FK와 cascade를 흉내 낸다. 공용 계약 테스트(`describePasskeyContract`)에 cascade·FK 실패·승격 연결이 있고, `passkeysHttp.test.ts`의 결정적 경합 테스트가 `recordUse` 직후(= `verifyLogin`과 `startSession` 사이)에 관리자 초기화를 끼워 넣는다.

### 설정
- `GPTDBA_REQUIRE_PASSKEY`(코드 기본 `false`, `compose.deploy.yaml` 기본 `true`), `GPTDBA_WEBAUTHN_RP_ID`, `GPTDBA_WEBAUTHN_RP_NAME`. 값이 잘못되면(true/false가 아님, 명시한 RP ID가 허용 origin의 호스트·상위 도메인이 아님) 시작을 거부한다. RP ID를 비우면 첫 origin의 호스트를 쓴다(기본 개발 origin이면 `localhost`).
- 서버 시작 로그에 RP ID와 요구 여부가 한 줄 남는다.

### 알려 둘 점
- 웹이 쓰는 새 응답 필드: `/auth/me`의 `authMethod`, `passkeyEnrollmentRequired`, `passkeyCount`. 사용자 목록(`GET /users`)에는 패스키 수를 넣지 않았다. 관리자 화면은 `GET /admin/users/:uid/passkeys`로 사용자별로 읽는다.
- 로그인 화면의 `PASSKEY_REQUIRED`는 401 + `code`로 온다. 만료·정지 등 나머지 실패와 구분할 수 있다.
