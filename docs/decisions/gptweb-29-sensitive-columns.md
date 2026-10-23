# GPTWEB-29 민감정보 열 탐지·태깅

- 상태: 구현됨 (브랜치 `feat/gptweb-29-sensitive-columns`)
- 무엇을 하나
  - 열 이름과 주석 패턴으로 민감정보 후보를 제안한다(주민번호, 전화, 이메일, 계좌 등).
  - 담당자가 후보를 확정한다.
  - 확정된 열은 검색·정의서·MCP 응답에 표시한다.
  - 행 데이터 미리보기 권한과 연동한다.
- 완료 기준
  - 행 데이터를 읽지 않고 메타데이터만으로 탐지한다.
  - 오탐으로 제외한 기록을 남긴다.

## 1. 탐지 (core 순수 함수 `detectSensitiveColumn(column, object)`)

- **입력**: 열 이름, 수집 주석, 팀 설명, 데이터 타입, 객체 이름. 행 값은 절대 쓰지 않는다.
- **이름 정규화**
  - camelCase와 snake_case를 토큰으로 나누고 소문자로 바꾼다. 예: `custPhoneNo` → `cust phone no`.
  - 흔한 접두사(`cust`, `usr`, `emp`, `mbr`)는 무시하지 않는다. 대신 핵심 토큰 조합으로 판정한다.
- **규칙**: 분류마다 high와 medium 패턴을 둔다. 한글 주석과 영문·한국식 약어를 모두 본다.

  | 분류 | high 예 | medium 예 |
  |---|---|---|
  | `resident_id` | `jumin`, `rrn`, `ssn`, `resident_no`, 주석 "주민등록번호/주민번호/외국인등록번호" | `regno` + 개인 맥락 |
  | `phone` | `phone`, `mobile`, `tel_no`, `hp_no`, `cell`, 주석 "전화/휴대폰/연락처" | `tel`, `hp` 단독 |
  | `email` | `email`, `e_mail`, `mail_addr`, 주석 "이메일/메일" | `mail` 단독 |
  | `bank_account` | `account_no`, `acct_no`, `bank_acct`, 주석 "계좌" | `acct`, `account` + 숫자형 아님 |
  | `card_number` | `card_no`, `card_num`, `pan`, 주석 "카드번호" | `card` + `no` 없음 |
  | `address` | `address`, `addr`, `zip`+`addr`, 주석 "주소" | `zip_code`, `postcode` |
  | `birth_date` | `birth`, `dob`, `birthday`, 주석 "생년월일/생일" | `birth_yy` |
  | `passport` | `passport`, 주석 "여권" | |
  | `driver_license` | `license_no`+`driver`, 주석 "운전면허" | `license_no` |
  | `person_name` | 주석 "성명/이름/고객명/환자명" | `name` 토큰 + 사람 맥락(`cust`, `user`, `emp`, `patient`, `member`). 테이블·코드 이름(`table_name`, `code_nm`)은 제외 |
  | `credential` | `password`, `passwd`, `pwd`, `secret`, `api_key`, `access_token`, 주석 "비밀번호" | `token`, `salt`, `hash`(+`pw`) |
  | `ip_address` | `ip_addr`, `client_ip`, `remote_ip` | `ip` 단독 |
  | `location` | `latitude`, `longitude`, `gps` | `lat`, `lng`, `lon` |

- **결과**
  - 한 열에 여러 분류가 맞으면 신뢰도가 가장 높은 것 하나와 그 근거를 고른다. 동률이면 표의 순서를 따른다.
  - `reasons`는 `name:<토큰>`이나 `comment:<단어>` 형식이다.
- **제외 규칙**
  - 데이터 타입이 boolean이거나, 날짜인데 분류가 `phone`처럼 타입과 맞지 않으면 신뢰도를 낮추거나 제외한다.
  - `*_yn`, `*_cnt`, `*_count`, `*_type`, `*_cd` 접미사는 제외한다. 예: `phone_yn`.
- **테스트**: 한국 실무 명명(`cust_hp_no`, `jumin_no`, `acct_no`, `card_no`, `zip_cd`, `addr1`)과 영문 명명의 양성·음성 예를 50개 넘게 만든다.

## 2. 결정 저장 (column overlay 확장, migration 0008)

- `column_overlays`에 열을 추가한다.

  | 열 | 내용 |
  |---|---|
  | `sensitive_status` | null, `confirmed`, `dismissed` |
  | `sensitive_category` | |
  | `sensitive_decided_by` | |
  | `sensitive_decided_at` | |

- **기존 `personal_info`와의 관계**
  - `confirmed`로 확정하면 `personal_info = true`로 맞춘다.
  - 반대로 기존에 `personal_info = true`였던 열은 마이그레이션에서 `confirmed`(분류 `other`)로 옮긴다.
  - 이후 화면의 "개인정보" 체크는 `confirmed`/`clear`와 연동한다. 단일 진실은 `sensitive_status`다.
- **overlay 이력**(GPTWEB-11 `overlay_history`)에 결정 변경이 남는다. 이것이 "오탐 제외 기록"이다. 누가 언제 어떤 분류를 제외했는지 남는다.
- 재수집해도 결정은 그대로다. overlay는 열 id 기준이라 재수집과 무관하다.
- 결정은 했는데 그 열이 사라졌다면 목록에 나오지 않는다. overlay 정리 규칙은 기존과 같다.
- **낙관적 잠금**: 항목마다 `expectedVersion`을 받는다. 충돌하면 그 항목만 `VERSION_CONFLICT`로 실패한다.

## 3. API

- `GET /connections/:cid/sensitive`(read): `SensitiveColumnsResponse`.
  - 최신 수집(또는 `collection`)의 모든 열에 탐지를 돌리고, overlay 결정과 합친다.
  - 필터와 커서를 받는다. 커서는 (수집, 필터)에 묶는다.
  - 탐지 결과는 (수집 id) 키로 LRU 캐시한다.
- `POST /connections/:cid/sensitive/decisions`(edit): 최대 500항목. 결과는 항목별로 돌려준다.
- **표시**
  - 검색 결과의 열 항목에 `sensitive`(확정 분류)를 붙인다.
  - 객체 상세의 열 목록(`columns` 응답)에 `sensitive: { status, category }`와 후보(`candidate`)를 붙인다.
  - 정의서 내보내기(GPTWEB-24)의 열 표에 "민감정보" 열(확정 분류의 한글 이름)을 둔다. 기존 "개인정보" 열을 대체한다.
  - MCP `get_object`의 열에 `sensitive` 분류를 넣는다.
- **미리보기 연동**
  - `GET /objects/:oid/preview`는 확정된 민감 열의 값을 `••••`로 바꾼다.
  - 연결 `admin` 수준 사용자는 원래 값을 본다.
  - 응답의 `maskedColumns`에 가린 열 이름을 넣는다.
  - 감사 로그(GPTWEB-31) `object.preview`의 details에 `masked`(가린 열 수)를 남긴다.
  - 어댑터에서 받은 행을 서버에서 가리므로 브라우저로 원래 값이 가지 않는다.

## 4. 웹

- 연결 화면에 "민감정보" 메뉴를 둔다(`/c/:cid/sensitive`).
  - 탭: 후보(기본), 확정, 제외됨.
  - 테이블별로 묶는다. 열 이름, 타입, 주석, 분류(바꿀 수 있는 select), 신뢰도, 근거를 보여 준다.
  - 체크박스로 고른 뒤 일괄 "확정"이나 "오탐 제외"를 한다. 확정 탭에서는 "해제"도 된다.
  - 편집 권한이 없으면 읽기 전용이다.
- 객체 상세의 열 표에서는 확정된 열에 분류 배지를 단다. 후보에는 점선 배지 "민감정보 후보?"를 달고, 편집 권한이 있으면 확정과 제외를 바로 할 수 있다.
- 검색 결과의 열 항목에 민감 배지를 단다.
- 미리보기는 가린 셀을 회색으로 표시하고 "민감정보(관리자만 볼 수 있음)" 툴팁을 단다.

## 5. 범위 밖

- 행 값 샘플링 기반 탐지(이슈 범위 밖).
- 사용자 정의 탐지 규칙(GPTWEB-28 용어 사전과 함께 검토).
- 열 단위 미리보기 권한 세분화(GPTWEB-14).

## 6. 구현 메모

core와 server 구현에서 설계를 구체화하거나 덧붙인 결정이다.

### 탐지 (`packages/core/src/domain/sensitiveDetection.ts`)

- 입력은 `{ name, dataType?, comment?, teamComment? }`와 객체 `{ name }`이다. 반환은 `SensitiveCandidateDto | undefined`다.
- 토큰은 camelCase, snake_case, 숫자 경계로 나눈다(`addr1` → `addr`, `1`). 이름에 한글이 있으면 주석 패턴을 이름에도 적용한다(`전화번호` → `name:전화`).
- 이름 규칙은 high와 medium으로 나눈다. "단독" 규칙(`mail`, `tel`, `hp`, `cell`, `card`, `acct`, `ip`, `lat`, `token`, `salt`, `zip`)은 토큰이 그 단어 하나이거나 사람·위치 수식어(`cust`, `user`, `emp`, `reg`, `main` 등)만 더 있을 때 맞는다. `mail_box_id`, `account_balance`는 맞지 않는다.
- 접미사 제외는 `yn`, `cnt`, `count`, `type`, `typ`, `cd`, `code`, `flag`, `flg`다. 우편번호(`zip_cd`, `zip_code`, `postcode`)만 예외로 medium `address`가 된다.
- 데이터 타입이 불리언이나 길이 1 문자(`char(1)`, `bit`, `tinyint(1)`, `number(1)`)이면 열 전체를 제외한다. 날짜·시간형이면 `birth_date` 외 분류를 제외한다. `bank_account` 단독 규칙과 `person_name`은 숫자형을 제외한다.
- `address`는 앞 토큰이 `mail`, `email`, `ip`, `mac`, `url`, `web`, `host`, `server` 등이면 맞지 않는다(`mail_addr`는 `email`, `ip_addr`는 `ip_address`). 주석 "IP 주소", "이메일 주소"도 주소로 세지 않는다.
- `person_name`은 `table`, `code`, `file`, `prod`, `item` 같은 비인물 토큰이 이름에 있으면 제외한다(`table_name`, `code_nm`). 이름이 `name`/`nm` 하나뿐이면 객체 이름의 사람 맥락(`employee`)으로 판정한다. 주석 "이름"은 주석이 "이름"으로 시작할 때나 "고객/직원/담당자 이름"처럼 사람이 붙을 때만 센다("상품 이름"은 제외).
- 신뢰도는 이름과 주석 중 높은 쪽이다. 같으면 표 순서(`SENSITIVE_CATEGORIES`)가 이긴다. `reasons`에는 이름 근거와 주석 근거를 모두 담는다.
- 팀 설명(`teamComment`)도 주석처럼 쓴다. 100k 열 탐지 성능 테스트가 있다.
- `SENSITIVE_CATEGORY_LABELS`(한글 이름)와 `isSensitiveCategory`를 core에서 내보낸다. 정의서 내보내기가 이 이름을 쓴다.

### 저장

- `ColumnMetadataInput.sensitive`는 `{ status, category }` 또는 `null`(해제)이다. `undefined`는 기존 결정을 유지한다.
- 결정한 사람과 시각은 상태나 분류가 바뀔 때만 갱신한다. 같은 결정을 다시 보내거나 다른 필드를 수정해도 그대로다.
- `personalInfo`는 결정을 읽기만 하는 거울이다. 항상 `status === "confirmed"`로 맞춘다. 일반 열 overlay 쓰기(`PUT /overlays/columns/:colId`, `putColumnOverlay`)는 `personalInfo`를 무시한다. 결정을 만들거나 바꾸거나 해제하지 못한다. 확정과 해제는 `sensitive` 입력(결정 API)만 한다. `personalInfo: false`가 확정을 지워 미리보기 마스킹을 풀던 문제를 막기 위한 결정이다.
- 레거시 가져오기만 `personalInfo: true`를 `sensitive: { confirmed, other }`로 명시적으로 옮긴다. `false`는 아무것도 하지 않는다.
- migration 0008: `sensitive_status`, `sensitive_category`, `sensitive_decided_by`(`users` 삭제 시 null), `sensitive_decided_at`을 추가한다. 상태와 분류는 함께 null이거나 함께 값이 있어야 한다(check). 기존 `personal_info = true`는 `confirmed`/`other`로 옮기고, 결정자는 `updated_by`, 시각은 `updated_at`을 쓴다.
- overlay 이력의 열 스냅샷에 `sensitiveStatus`, `sensitiveCategory`, `sensitiveDecidedBy`, `sensitiveDecidedAt`이 들어간다. 제외한 기록은 이 이력이다.
- 레거시 가져오기 검증은 파생된 결정의 시각·결정자를 비교하지 않는다.

### API

- `GET /connections/:cid/sensitive`: `status`(기본 `candidate`), `schema`(스키마 id 또는 이름), `category`, `limit`(기본 100, 최대 500), `cursor`, `collection`.
  - 요약 개수는 `schema`·`category` 필터를 따르고 `status`는 따르지 않는다(탭 개수용).
  - 커서는 (수집 id, 필터 지문, 마지막 행 키)를 담는다. 수집이나 필터가 다르면 422 `INVALID_ARGUMENT`다. 키 기반이라 결정을 바꿔도 페이지가 밀리지 않는다.
  - 탐지는 `연결 id:수집 id` 키 LRU(기본 8개)에 캐시한다. 캐시에는 탐지된 열만 있고 결정은 요청마다 overlay에서 얹는다. 결정은 캐시를 무효화하지 않는다.
  - 팀 설명은 수집 데이터가 아니므로 캐시에 넣지 않는다. 팀 설명이나 결정이 있는 열만 요청 때 다시 읽어 판정한다.
  - overlay가 있는 열은 결정이 없어도 `overlayVersion`을 돌려준다. 클라이언트가 그 값을 `expectedVersion`으로 쓴다.
  - 결정자 이름은 사용자 저장소에서 읽는다. 사용자가 삭제됐으면 `decidedBy`는 null이다.
- `POST /connections/:cid/sensitive/decisions`: 항목은 순서대로 하나씩 적용한다.
  - 실패 코드는 `VERSION_CONFLICT`(현재 버전을 `overlayVersion`으로 함께 준다), `INVALID_ARGUMENT`, `NOT_FOUND`다. 한 항목의 실패가 다른 항목을 막지 않는다.
  - `confirm`은 분류가 필요하다. `dismiss`는 분류를 생략하면 탐지된 분류, 없으면 `other`로 기록한다.
  - `clear`는 overlay가 없고 `expectedVersion`이 null이면 쓰기 없이 성공한다. 결정이 없는 overlay이면 버전만 확인하고 쓰지 않는다. 최신 수집에서 사라진 열이라도 기존 결정이면 해제할 수 있다.
  - 열이 최신 수집의 그 객체에 속하는지 확인한다. 경로 검증은 400(스키마), 항목 검증은 항목별 결과다.
- 열 응답(`ColumnDto`)에 `sensitive`, `candidate`가 붙는다. `candidate`는 결정이 없을 때만 있다. `ColumnOverlayDto.sensitive`와 `personalInfo`도 있다.
- 검색에는 열 단위 결과가 없어 `SearchHitDto.sensitiveColumns`(`columnId`, `name`, `category`)를 두었다. 히트 객체의 확정된 열만 담는다. MCP `search_objects`도 같은 응답을 쓴다.
- MCP `get_object`는 열 응답을 그대로 쓰므로 `sensitive`와 `candidate`가 들어간다.
- 정의서 내보내기: 열 표의 "민감정보" 칸에 확정 분류의 한글 이름을 쓴다. 제외됨은 비운다. 결정 없이 `personalInfo`만 있는 입력은 "기타"로 쓴다.
- 감사: `GET /sensitive`는 기록하지 않고(skip) `POST /sensitive/decisions`는 `sensitive.decide`로 기록한다. 감사 `details` 허용 키에 `masked`를 추가했다. `object.preview`는 가린 열이 1개 이상일 때만 `masked`를 남긴다.
- 토큰 범위: `GET`은 `read` 경로라 토큰이 호출할 수 있고, `POST`는 `edit`라 막힌다. 별도 규칙 없이 기존 도출 규칙이 적용된다.

### 미리보기 마스킹

- `SourceService.preview`가 응답을 만들기 전에 확정된 열의 모든 셀을 `••••`로 바꾼다. 원래 값은 직렬화되지 않는다. NULL도 가린다(NULL 여부도 알리지 않는다).
- 연결 수준이 `admin`이면 원래 값을 본다(시스템 관리자 포함). 이때 `maskedColumns`는 빈 배열이다.
- 열 이름은 요청한 수집과 최신 수집의 열에서 찾고, 대소문자를 구분하지 않고 비교한다(Oracle 대문자). 두 곳에서 못 찾은 확정 열은 열 id의 마지막 `.` 뒤 이름으로 비교한다. 오래된 수집이 있을 때 가릴 수는 있어도 새어 나가지는 않는다.
- **이름 범위**: 이름 비교는 미리보기하는 객체 안에서만 한다. 다른 테이블에서 확정한 같은 이름의 열은 이 테이블을 가리지 않는다.
- **뷰와 의존성**: 뷰는 기초 테이블의 확정 열을 그대로 노출할 수 있다. 그래서 객체의 바깥 방향 의존성(GPTWEB-25 `getDependencies`, catalog와 parsed 모두)을 최대 깊이 3까지 따라간다(순환 안전). 의존 대상(테이블·뷰)의 확정 열과 이름이 같은 뷰 열(대소문자 무시)을, 뷰 자신의 확정 열과 함께 관리자가 아닌 사용자에게 가린다.
- **의존성 데이터가 없는 뷰**: 수집에 의존성 데이터가 없으면(`collected: false`) 안전한 쪽으로 가린다. 같은 스키마의 어떤 확정 열과 이름이 같은 뷰 열이든 가린다. 소속 스키마를 알 수 없는 확정 열도 포함한다.
- **한계(별칭)**: 이름을 바꾼 별칭(`select hp_no as contact`)은 이름으로 알 수 없어 자동으로 가리지 못한다. 뷰 열도 탐지 후보이므로 민감정보 화면에서 그 열을 직접 확정하면 가려진다. 계산식으로 만든 열도 같다.
- 가릴 열을 읽는 데 실패하면 요청이 실패한다. 원래 값을 그대로 주지 않는다.
- 테스트(`sensitiveHttp.test.ts`)가 edit/read 수준 응답 전체(`raw`)에 원래 값이 없음을, 감사 로그에도 값이 없음을 확인한다.

### 범위 밖 / 남긴 것

- 사용자 정의 탐지 규칙, 행 샘플링 탐지, 열 단위 미리보기 권한은 설계대로 범위 밖이다.
- 결정 변경은 검색 색인을 갱신하지 않는다(검색 문서에 민감정보를 넣지 않고 응답 때 얹는다).
