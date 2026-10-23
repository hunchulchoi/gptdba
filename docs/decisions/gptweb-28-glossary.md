# GPTWEB-28 표준 용어 사전·명명 규칙 검사

- 상태: 구현됨 (브랜치 `feat/gptweb-28-glossary`)
- 범위
  - 표준 단어·용어·도메인(데이터 타입·길이) 사전을 관리한다.
  - 열 이름·약어·타입을 사전과 대조해 위반을 보고한다.
- 완료 기준
  - 사전을 CSV·xlsx로 가져올 수 있다.
  - 연결별 위반 목록을 보여 준다.
  - 예외를 승인할 수 있다.
  - 용어로 열을 검색할 수 있다.
- 모델은 국내 데이터 표준화 관행(행안부·공공데이터 표준 가이드)을 따른다. **단어 → 도메인 → 용어** 순서다.
  - 단어(표준 단어): `고객` = `CUST`
  - 도메인(표준 도메인): `번호V20` = `varchar(20)`
  - 용어(표준 용어): `고객번호` = `CUST_NO`, 단어는 [고객, 번호], 도메인은 `번호V20`

## 1. 사전 (팀 공용, migration 0009)

- 사전은 연결과 무관하게 **하나**다. 조직의 표준은 하나이기 때문이다.
- 권한: 쓰기는 시스템 관리자만 한다. 읽기는 로그인한 모든 사용자가 한다.
- 테이블

  | 테이블 | 열 |
  |---|---|
  | `glossary_words` | `name`(유일), `abbreviation`(대문자·유일), `english_name`, `description`, `synonyms text[]`(대문자), `is_class_word`, `version` |
  | `glossary_domains` | `name`(유일), `domain_group`, `data_type`, `length`, `scale`, `description`, `version` |
  | `glossary_terms` | `name`(유일), `column_name`(대문자·유일), `word_ids uuid[]`, `domain_id`(지우면 null), `description`, `version` |
  | `glossary_meta` | `glossary_version bigint` |

  - `glossary_meta.glossary_version`은 사전이 바뀔 때마다 1씩 오른다. 검사 결과 캐시의 키로 쓴다.
- **일관성**
  - 동의어는 다른 단어의 약어나 동의어와 겹칠 수 없다.
  - 용어의 `column_name`은 그 용어 단어들의 약어를 `_`로 이은 것과 같아야 한다. 다르면 저장할 때 400이다.
  - 용어가 참조하는 단어는 지울 수 없다(409 `IN_USE`).
- **CRUD**: `expectedVersion`을 받는다. 충돌하면 409 `VERSION_CONFLICT`와 함께 현재 값(`current`)을 돌려준다.

## 2. 가져오기·내보내기

- **xlsx 형식**: 시트 3개("단어", "도메인", "용어"). 첫 행은 한글 헤더다.
  - 단어: 한글명, 영문약어, 영문명, 설명, 동의어(쉼표 구분), 분류어여부(Y/N)
  - 도메인: 도메인명, 도메인그룹, 데이터타입, 길이, 소수점, 설명
  - 용어: 한글명, 컬럼명, 구성단어(공백이나 쉼표로 구분한 한글명들), 도메인명, 설명
- **CSV 형식**: 파일 하나에 한 종류. `kind` 쿼리로 종류를 지정한다(`words|domains|terms`). UTF-8(BOM 허용)과 CP949를 감지한다. 한국 실무에서 엑셀로 저장한 CSV가 흔하기 때문이다.
- **가져오기 모드**
  - `merge`(기본): 키로 덮어쓰거나 추가한다. 키는 단어가 한글명, 도메인이 도메인명, 용어가 한글명이다.
  - `replace`: 파일에 없는 항목을 지운다. 지울 수 없는 항목이 있으면 오류다.
- **진행**
  - 먼저 `dryRun=true`로 미리 보고 적용한다.
  - 오류가 하나라도 있으면 적용하지 않는다. 모두 적용하거나 모두 적용하지 않는다(트랜잭션 하나).
  - 파일은 최대 5MB, 행은 시트당 2만이다.
- **내보내기**: 템플릿 xlsx(헤더와 예시 행)를 받을 수 있고, 현재 사전을 xlsx나 CSV로 내보낼 수 있다.
- **xlsx 처리**
  - 읽을 때는 exceljs(서버에 이미 있음)를 쓴다.
  - 셀 수식은 값으로만 읽고 평가하지 않는다.
  - 내보낼 때는 GPTWEB-24 규칙을 따른다(텍스트 셀, 수식 주입 방지).

## 3. 명명 규칙 검사 (core 순수 함수 `checkColumnNaming`)

- **입력**: 열 이름, 열 데이터 타입, 사전 인덱스.
- **토큰화**
  - `_`, `-`, 공백, camelCase 경계로 자른다.
  - 대문자로 바꾼다.
  - 숫자만 있는 토큰은 앞 토큰에 붙인다(`ADDR_1` → `ADDR1`은 단어 `ADDR`의 연번으로 본다). 다만 사전에 숫자가 붙은 약어가 있으면 그것을 우선한다.
- **규칙**(먼저 맞는 것부터)
  1. `NON_STANDARD_WORD` (error): 토큰이 어떤 단어의 동의어다. 제안은 그 단어의 표준 약어다.
  2. `UNKNOWN_WORD` (error): 토큰이 약어도 동의어도 아니다. 제안은 편집 거리 2 이하의 약어 3개까지다.
  3. 모든 토큰이 표준이면 이름 전체를 용어의 `column_name`과 대조한다.
     - 용어가 있고 도메인이 있으면 타입을 비교한다. 다르면 `DOMAIN_MISMATCH`(error)이고, 제안은 "번호V20 = varchar(20)" 같은 형태다.
     - 용어가 없으면 `UNREGISTERED_TERM`(warning)이다.
- **타입 비교**
  - DB별 타입 이름을 정규화한다. 예: `varchar2`·`character varying`·`nvarchar` → `varchar`, `number(p,0)`·`int` → `integer`/`numeric`, `datetime`·`timestamp(6)` → `timestamp`.
  - 길이는 수집된 `dataType` 문자열에 있을 때만 비교한다.
  - **한계**: PostgreSQL 어댑터의 `dataType`에는 길이와 정밀도가 없다(GPTWEB-27 기록). 그래서 PostgreSQL은 타입 계열만 비교하고, 길이를 비교하지 못한 사실을 메시지에 적는다.
- **검사 대상**: table과 view의 열이다. 객체 이름 검사는 범위 밖이다.
- **사전이 비어 있으면** 검사를 끈다. 응답에 0건과 `glossaryVersion` 0을 주고, 화면에서 "사전을 먼저 등록하세요"라고 안내한다.

## 4. 위반 목록·예외

- `GET /connections/:cid/naming`(read): 위반 목록.
  - 필터는 상태(open, excepted, all), 규칙, 심각도, 스키마다.
  - 요약은 검사한 열 수, 준수, 오류, 경고, 예외다.
  - 결과는 (수집 id, 사전 버전) 키로 LRU 캐시한다.
  - 커서는 수집, 사전 버전, 필터에 묶는다.
- **예외**(migration 0009 `naming_exceptions`)
  - 열: `connection_id`, `column_id`, `rule`, `reason`, `approved_by`, `approved_at`. 유일 키는 (connection, column, rule)이다.
  - 승인과 해제는 연결 **admin** 수준만 할 수 있다.
  - 재수집해도 남는다(열 id 기준). 사유는 필수이고 500자까지다.
  - 감사 로그에 남는다(GPTWEB-31 규칙 표에 추가).

## 5. 용어로 열 검색

- `GET /connections/:cid/naming/term-columns?term=`
  - 한글 용어명이나 단어명을 물리 이름으로 바꾼다. 용어는 `column_name`이고, 단어는 약어 토큰을 포함한 열이다.
  - 그 이름을 가진 열을 찾는다. 같은 열은 한 번만 보여 준다.
- **일반 검색(GPTWEB-9) 확장**
  - 질의가 용어명이나 단어명과 정확히 같으면, 그 물리 이름으로도 문자열 검색을 한 번 더 해서 결과에 합친다(정확 일치 순위 규칙은 유지).
  - 응답의 `expandedFrom`에 확장 내역을 준다.
- MCP `search_objects`도 같은 서비스를 쓰므로 자동으로 확장된다.

## 6. 웹

- **상단 메뉴 "용어 사전"**(`/glossary`)
  - 단어, 도메인, 용어 탭이 있고 각각 검색과 정렬을 할 수 있다.
  - 관리자는 추가, 수정, 삭제를 한다.
  - 가져오기 대화상자: 파일 선택 → 미리 보기(추가·수정·삭제 수와 오류 행) → 적용. 템플릿 받기와 내보내기도 있다.
- **연결 메뉴 "명명 규칙"**(`/c/:cid/naming`)
  - 요약(준수율), 필터, 위반 표를 보여 준다. 표 열은 테이블.열, 타입, 규칙, 메시지, 제안이다.
  - 연결 관리자는 예외를 승인하거나 해제한다. 사유를 입력하는 대화상자가 있다.
- 객체 상세의 열 표에서는 위반이 있는 열에 경고 아이콘과 툴팁(메시지)을 단다.
- 검색 화면에서 확장이 일어나면 "용어 '고객번호' → CUST_NO 로도 찾았습니다"라고 안내한다.

## 7. 범위 밖

- 객체(테이블) 이름 규칙.
- 사용자 정의 정규식 규칙.
- 사전 버전 이력과 승인 워크플로.
- 연결별로 다른 사전.
- AI 용어 추천(GPTWEB-32~34).

## 8. 구현 메모

core와 서버 구현(웹 제외)에서 설계 문서보다 구체화하거나 달리 정한 것을 적는다.

### 8.1 구조

- **core**
  - `domain/glossaryTypes.ts`: 타입 정규화(`parseDataType`), 도메인 타입 검증(`normalizeDomainType`), 타입 비교(`compareDataType`).
  - `domain/glossaryModel.ts`: 입력 정규화, 사전 전체 검증(`validateGlossary`), CRUD 규칙(`applyGlossaryMutation`), 가져오기 계획(`planGlossaryImport`).
  - `domain/glossaryNaming.ts`: 토큰화(`tokenizeForNaming`), 사전 인덱스, 검사(`checkColumnNaming`), 용어 해석(`resolveTermQuery`).
  - 포트: `GlossaryRepository`, `NamingExceptionRepository`. 메모리 구현과 계약 테스트는 `@gptdba/core/testing`에 있다.
  - 메모리와 PostgreSQL 저장소가 **같은 core 함수**를 쓰므로 규칙이 한 곳에만 있다. 저장소는 읽고, core가 계획하고, 저장소가 쓴다.
- **서버**
  - 마이그레이션 `0009_glossary.sql`, `PostgresGlossaryRepository`, `PostgresNamingExceptionRepository`.
  - 서비스: `GlossaryService`, `NamingService`, `GlossaryIndexProvider`(사전 버전이 바뀔 때만 인덱스를 다시 만든다).
  - 파일: `glossaryFiles.ts`(CSV·xlsx 읽기와 쓰기).
  - 라우트: `glossaryRoutes.ts`, `namingRoutes.ts`. 둘 다 `registerCollectionRoutes`에서 등록한다. `deps.glossary`가 없으면 등록하지 않는다.

### 8.2 설계와 달라지거나 구체화한 점

| 항목 | 결정 |
|---|---|
| **PostgreSQL의 길이 정보** | §3의 "PostgreSQL 어댑터의 `dataType`에는 길이와 정밀도가 없다"는 **문자열 길이에는 틀렸다**. 어댑터는 `VARCHAR(10)`, `CHAR(3)`을 준다. 없는 것은 숫자의 정밀도와 소수점(`numeric`)이다. 구현은 수집된 문자열에 있는 값만 비교하므로 어느 쪽이든 맞다. 실DB 인수 테스트(`naming.acceptance.test.ts`)가 두 DB의 실제 문자열을 단언한다. |
| 길이를 비교하지 못한 사실 | 타입 계열이 달라 DOMAIN_MISMATCH가 날 때, 도메인에 길이가 있고 수집된 타입에 길이가 없으면 메시지 끝에 "수집된 타입에 길이 정보가 없어 길이는 비교하지 못하고 타입 계열만 비교했습니다"를 붙인다. 숫자 정밀도를 못 보는 PostgreSQL의 `numeric`은 계열이 같으면 통과한다(위반으로 보이지 않는다). |
| 오류 상태 코드 | 사전 쓰기의 값 오류와 `column_name` 불일치는 **400** `INVALID_ARGUMENT`(설계 §1). 이름·약어 충돌은 409 `CONFLICT`, 단어를 용어가 쓰는 경우는 409 `IN_USE`(core에 `InUseError` 추가). 연결 쪽(예외 승인)의 값 오류는 기존 규칙대로 422다. |
| 약어 형식 | 영문 대문자와 숫자만(1~64자). `_`가 있으면 토큰으로 갈라져 영영 맞지 않기 때문이다. 동의어도 같다. |
| `column_name` 생략 | 용어 쓰기에서 생략하면 구성 단어의 약어를 `_`로 이어 채운다. 주면 이어 붙인 것과 같아야 한다(대소문자 무시). |
| 약어를 바꾸면 | 그 단어를 쓰는 용어의 `column_name`을 같이 고치고(용어 버전 +1) 한 번의 변경으로 처리한다. 막으면 단어와 용어를 서로 기다리게 되어 바꿀 수 없다. |
| 도메인을 지우면 | 용어는 남고 도메인만 비운다(용어 버전 +1). 설계 §1 그대로다. 가져오기 replace도 같다. |
| `expectedVersion` | PUT은 본문에 필수. DELETE는 쿼리 `?expectedVersion=`이며 선택이다(주면 검사한다). 충돌 응답의 `current`는 저장된 항목이다(이미 지워졌으면 null). |
| 쓰기 직렬화 | PostgreSQL은 `glossary_meta` 한 줄을 `for update`로 잠근 트랜잭션 안에서 읽고, 계획하고, 쓴다. 쓰는 쪽이 줄을 서므로 경쟁하는 쓰기는 한쪽만 이긴다. `glossary_version`은 변경 한 번에 정확히 1 오른다(변경이 없는 가져오기는 오르지 않는다). 유일성 제약은 `deferrable initially deferred`다(가져오기에서 이름을 서로 바꿔도 커밋 때 판단한다). |
| 가져오기 범위 | xlsx는 파일에 있는 시트만 대상이다(없는 시트는 건드리지 않는다. replace도 같다). CSV는 `kind`의 종류만 대상이다. |
| 가져오기 키 | 설계대로 단어·용어는 한글명, 도메인은 도메인명이다. 같은 값이면 "수정"으로 세지 않는다(버전도 그대로). |
| 오류 응답 | 행 오류가 있어도 **HTTP 200**이고 `errors`에 시트·행·메시지를 준다(적용하지 않음). 파일을 읽을 수 없을 때(zip 아님, 시트 없음, 헤더 없음, 행 초과)만 400 `BAD_FILE`, 5MB 초과는 413 `FILE_TOO_LARGE`. 이미 있는 항목이 가져오기로 깨지면 행 0과 "기존 항목:" 머리말로 알린다. 오류는 200개까지만 담는다. |
| 업로드 방식 | **`@fastify/multipart` 10.1.3**(정확 버전, 2주 이상 된 릴리스)을 설치했다. 계약의 "multipart"와 맞고 한도(파일 1개, 5MB, 필드 0)를 라이브러리가 지킨다. 이 라우트만 담은 캡슐화된 플러그인에 등록해 다른 라우트의 본문 파싱은 그대로다. 필드 이름은 `file`. 확장자(`.csv`, `.xlsx`)로 종류를 정한다. |
| xlsx 안전 | 읽기 전에 zip 중앙 디렉터리에 적힌 압축 해제 크기(합 64MB)와 항목 수(2000)를 검사한다(압축 폭탄 방어). 수식 셀은 저장된 결과 값만 읽고 평가하지 않는다. 한 번에 하나만 처리한다(세마포어 1, 2초 기다린 뒤 503 `BUSY`). |
| CSV | 직접 짠 RFC 4180 파서. UTF-8(BOM 허용)을 엄격하게 시도하고 실패하면 `TextDecoder("euc-kr")`로 읽는다. 헤더는 순서와 무관하고 모르는 열은 무시한다. 내보내기는 BOM과 CRLF를 쓰고 `= + - @`로 시작하는 셀 앞에 `'`를 붙인다(감사 CSV의 `csvCell`). 가져올 때는 **셀 값을 바꾸지 않는다**(`'`를 벗기지 않는다). `'=text` 같은 정상 값이 손상되지 않게 하기 위해서다. 따라서 내보낸 파일을 CSV로 다시 가져오면 보호용 `'`가 값의 일부로 돌아온다(예: `=수식` → `'=수식`). 수식처럼 보이는 값은 xlsx로 왕복하면 문자열 셀로 그대로 유지된다. |
| CSV 내보내기 | `GET /glossary/export?format=csv&kind=words|domains|terms`. `kind`를 생략하면 `terms`. xlsx는 `kind`를 무시한다. 용어의 구성 단어는 `고객,번호`처럼 쉼표로 낸다. |
| 편집 거리 | 설계의 "편집 거리 2 이하"를 **세 글자 이하 토큰은 1**로 줄였다. 짧은 토큰은 거리 2면 거의 모든 약어가 걸려 제안이 쓸모없다. 제안은 가까운 순, 같으면 약어 순으로 3개까지. |
| 규칙 결과 | 한 열에 규칙별로 위반을 하나씩 낸다(`NON_STANDARD_WORD`와 `UNKNOWN_WORD`는 토큰이 여럿이어도 한 건에 `; `로 모은다). 단어 검사에 걸리면 용어·도메인 검사는 하지 않는다. 제안은 약어를 `, `로 이은 문자열이고, 연번이 있으면 붙은 채로 준다(`CUS1` → `CUST1`). |
| 연번 | 약어·동의어와 정확히 같은 토큰을 먼저 본다(`MM2`는 단어). 아니면 끝 숫자를 떼어 본다. 용어는 이름 그대로 찾고, 없으면 연번을 뗀 이름(`ADDR1` → `ADDR`)으로 찾는다. 첫 토큰이 숫자뿐이면 모르는 단어다. |
| 타입 비교 | 계열: varchar, char, text, integer, numeric, float, date, timestamp, time, boolean, binary, json, uuid(그 밖은 소문자 이름). `integer`와 소수점 0인 `numeric`은 서로 맞는 것으로 본다. 정수의 표시 폭(`int(11)`)과 timestamp 정밀도는 무시한다. varchar·char는 둘 다 길이가 있으면 같아야 하고, numeric은 정밀도·소수점이 둘 다 있으면 같아야 한다. 도메인 타입은 저장할 때 계열로 정규화한다(`VARCHAR2` → `varchar`). |
| 사전이 비면 | 단어가 하나도 없으면 검사를 끈다. 응답은 `glossaryVersion` 0, 요약 모두 0이다. 용어 검색 확장과 `term-columns`도 아무것도 찾지 않는다. |
| 위반 목록 | 요약은 **스키마 필터만** 반영한다(상태·규칙·심각도와 무관). `compliant`는 열린 위반이 없는 열 수, `errors`·`warnings`는 열린 위반 수, `excepted`는 예외로 가려진 위반 수다. 정렬은 스키마, 객체, 열 순서(ordinal), 열 id, 규칙 순이다. 캐시는 (연결, 수집, 사전 버전) 키 LRU 8개이고 예외는 요청 때 얹는다. 커서는 수집·사전 버전·필터에 묶여 어긋나면 422. |
| 예외 승인 | **지금 있는 위반만** 승인할 수 있다(아니면 422). 한 번에 200건, 전부 아니면 전무. 같은 (열, 규칙)을 다시 승인하면 사유·승인자·시각이 바뀐다. 해제는 `DELETE …/naming/exceptions?columnId=&rule=`이고 없으면 404. 응답은 `NamingExceptionResultDto`(계약에 추가). |
| `term-columns` | 사전의 이름과 **정확히** 같을 때만 풀린다. 용어는 정규화한 열 이름(또는 연번을 뗀 이름)이 `column_name`과 같은 열, 단어는 이름 토큰에 약어를 가진 열이다. 캐시 없이 수집 전체를 훑고 1000개까지 돌려준다. |
| 검색 확장 | 첫 페이지(커서 없음)만 확장한다. 물리 이름마다 exact·partial로 한 번 더 검색해 후보를 모으고(같은 객체는 점수 높은 쪽과 이유를 합친다), exact 우선·점수순으로 정렬해 `limit`개까지 남긴다. **응답은 `limit`를 넘지 않는다.** 앞의 `limit-1`개(k개)가 페이지 앞에 오고, 원래 질의는 `limit-k`로 검색해 나머지를 채운다. 원래 질의의 커서는 `limit-k`만큼만 소비하므로 정확하고 다음 페이지에서 빠지는 항목이 없다. 규칙상 원래 질의 몫으로 최소 1칸이 남는다(`limit` 1이면 앞에 두는 확장 hit은 0개). 앞에 온 확장 hit과 겹치는 원래 hit은 첫 페이지에서 뺀다. 그 객체가 뒤 페이지에 다시 나올 수 있다(허용, 누락은 없음). 원래 질의에 다음 페이지가 없으면 남은 확장 후보가 빈 칸을 채운다. 물리 이름이 질의와 대소문자만 다르면 확장하지 않는다. `expandedFrom`은 확장이 있을 때 항상 준다. MCP `search_objects`는 같은 서비스라 같은 동작이다. |
| 토큰 범위 | `GET /connections/:cid/naming*`은 `config.access: "read"`라 토큰이 읽을 수 있고, 예외 승인·해제와 `/glossary/*`는 토큰이 거부된다(기존 라우트 열거 테스트가 확인한다). |
| 감사 | `glossary.{word,domain,term}.{create,update,delete}`와 `glossary.import`(admin), `glossary.export`(read), `naming.exception_approve`·`naming.exception_revoke`(admin), `naming.term_columns`(read). 값은 남기지 않고 필드 이름과 개수만 남긴다. 허용 상세 키에 `mode`, `dryRun`, `count`를 더했다. `GET /glossary`, `template.xlsx`, `GET …/naming`은 제외한다. |

### 8.3 검증

- 단위: 타입 정규화, 토큰화·검사 규칙(공공 표준 이름 예: `CUST_NO`, `CUST_NM`, `ORD_DT`, `SALE_AMT`, `ADDR1`, `CUS_NO`, `CUST_NO varchar(10)` ↔ `번호V20`), 가져오기 계획.
- 계약(메모리 + PostgreSQL 같은 테스트): 사전 CRUD·버전·가져오기, 예외 저장소.
- 서버 HTTP(메모리 + PostgreSQL): 사전 라우트(권한·CRUD·가져오기·파일), 명명 라우트(위반·예외·용어 검색), 검색 확장, 감사.
- 실DB 인수(`test/acceptance/naming.acceptance.test.ts`): 임시 스키마(`gptdba_test_<hex>_nm`)에 표를 만들고 PostgreSQL·MariaDB에서 수집해 위반 목록을 단언한다. 항상 지운다.
