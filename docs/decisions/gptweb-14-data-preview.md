# GPTWEB-14 권한 분리된 행 데이터 미리보기

메타데이터 허브가 원본 행 값을 보여주는 유일한 경로. 노출 범위와 조회 기록 정책을 구현 전에 정하고, 아래 완료 조건에 매핑한다. 대부분은 GPTWEB-6·29에서 이미 구현되어 있었고 이번에 서버 스위치·행 상한·감사 행 수를 더했다.

## 1. 완료 조건 매핑

| 조건 | 구현 위치 |
|---|---|
| 별도 권한 | 연결별 `canPreview` grant (`packages/core/src/ports/accessControl.ts`, `apps/server/src/store/postgres/postgresPermissionService.ts`). 라우트 접근 등급 `preview` (`apps/server/src/http/collectionRoutes.ts`). 연결 admin은 항상 가능 |
| 행 수 제한 | 기본 20, 상한 100(`DEFAULT_PREVIEW_LIMIT`/`MAX_PREVIEW_LIMIT`, `apps/server/src/services/sourceService.ts`). 서버 상한 `GPTDBA_PREVIEW_MAX_ROWS`(`apps/server/src/previewConfig.ts`)로 더 낮출 수 있다. 어댑터도 100행으로 자른다 |
| 민감정보 표시 정책 | 확정 민감 열은 비-admin에게 서버에서 `••••`로 가림(GPTWEB-29, `SourceService.preview`·`sensitiveColumnNames`). 가림 계산 실패 시 요청 실패(원값 미노출) |
| 프로필(연결) 소유 확인 | 객체는 URL의 연결 안에서만 해석(`SourceService.resolve`), 권한은 `permissions.assert(user, connection, "preview")`를 라우트 가드와 서비스에서 이중 확인 |
| 노출 범위·조회 기록 정책 | 이 문서 §2·§3 |

## 2. 정책

- 볼 수 있는 사람: 해당 연결의 `canPreview` grant 보유자와 연결 admin. 시스템 관리자는 모든 연결의 admin으로 취급되어 미리보기가 가능하다. read 등급만으로는 불가.
- 대상: table·view 등 관계형 종류만. 프로시저·함수·패키지·트리거·시퀀스는 `UNSUPPORTED_CAPABILITY`(422). 어댑터가 `dataPreview` capability를 선언해야 한다.
- 행 수: 요청 `limit`은 1..상한(기본 상한 100). 상한 초과는 400. 기본 limit = min(20, 상한).
- 가림: 확정 민감 열(뷰는 의존 열을 따라 같은 이름 열 포함)은 비-admin에게 `••••`. 응답에 `maskedColumns`. 값은 직렬화 전에 서버에서 교체되어 브라우저는 원값을 받지 않는다.
- 감사: `object.preview`(read 범주)에 actor, 연결, 객체(target), 컬렉션 id(`?collection=`로 특정 수집을 지정한 경우만), 가려진 열 수(`masked`), 반환 행 수(`rows`)를 기록한다. 셀 값·열 이름·SQL은 기록하지 않는다(`AUDIT_DETAIL_KEYS` 허용 키 방식, `apps/server/src/http/auditRules.ts`). 거부(403)·실패도 같은 규칙으로 outcome이 기록된다.
- API 토큰·MCP 제외: 개인 API 토큰은 미리보기 불가(`apps/server/src/http/tokenScope.ts`), MCP 도구에도 미리보기가 없다.
- 비밀번호는 서버에서만 사용, 브라우저로 보내지 않는다. 원본 DB 호출은 동시성 제한·타임아웃·안전한 오류 매핑을 공유한다.

## 3. 새 스위치 (GPTWEB-14)

- `GPTDBA_PREVIEW_ENABLED` (기본 true): `false`/`off`/`0`/`no`면 서버 전체에서 미리보기 끔. admin 포함. 라우트는 권한 확인 후 `409 PREVIEW_DISABLED`(운영 설정으로 일시 불가하다는 뜻이라 403 권한 오류와 구분, 기존 `CONFLICT` 계열 409 사용)를 반환하고 어댑터는 호출하지 않는다. `GET /api/v1/auth/me`가 `previewEnabled: false`를 알려 웹이 탭을 숨긴다(구서버 응답에 없으면 켜진 것으로 간주).
- `GPTDBA_PREVIEW_MAX_ROWS` (1..100 정수, 기본 100): 1회 최대 행 수. 범위 밖·비정수는 시작 오류.
- 감사의 `rows`는 이 값과 무관하게 실제 반환 행 수.

## 4. 보류

- 열 단위 grant(특정 열만 허용) — 현재는 확정 민감 열 가림만.
- 사용자별 호출 속도 제한(현재는 원본 DB 동시성 상한만).
- Oracle 실서버 미리보기 확인(어댑터 단위 테스트까지만, PostgreSQL·MariaDB는 실서버 수용 테스트).
- 연결별(서버 전체가 아닌) 미리보기 끄기 스위치.
