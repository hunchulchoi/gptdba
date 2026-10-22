# GPTWEB-21 MariaDB 어댑터와 DB별 capability 매트릭스

## 결정
- 어댑터 `mariadb` (`packages/adapters/src/mariadbAdapter.ts`), 드라이버는 공식 `mariadb` 3.x(`@gptdba/adapters`만 의존). 생성자 주입(`createConnection`)으로 테스트에서 대체.
- 수집은 `information_schema`만 사용, 파라미터 없는 고정 SQL(`MARIADB_SQL`). 시스템 스키마(`information_schema`, `mysql`, `performance_schema`, `sys`) 제외. MariaDB의 database = 스키마, catalog는 항상 `def`(`catalog:def`). `spec.database`는 기본 DB일 뿐 수집 범위를 제한하지 않는다(비워도 됨).
- 종류: `TABLE_TYPE` `BASE TABLE`/`SYSTEM VERSIONED` → table, `VIEW` → view, `SEQUENCE` → sequence(테이블 아님, `COLUMNS`의 의사 컬럼은 버림). 뷰 `TABLE_COMMENT`의 리터럴 `VIEW`는 코멘트에서 제외. 컬럼 기본값 문자열 `NULL`은 기본값 없음으로 처리.
- 키: PK는 `TABLE_CONSTRAINTS`+`KEY_COLUMN_USAGE`, FK는 `REFERENTIAL_CONSTRAINTS`+`KEY_COLUMN_USAGE`, 인덱스는 `STATISTICS`. 복합 키는 `ORDINAL_POSITION`/`SEQ_IN_INDEX` 순. 수집 대상 밖(시스템 스키마 등)을 가리키는 FK, 표현식 인덱스 부분은 버린다. UNIQUE 제약은 별도 모델이 없어 unique 인덱스로만 나타난다.
- DDL: `SHOW CREATE <KIND> \`schema\`.\`name\``. 식별자는 백틱으로 감싸고 내부 백틱은 두 번 쓴다. 빈 이름·NUL은 `InvalidArgumentError`. 루틴/트리거 본문이 권한 부족으로 NULL이면 `QueryFailedError`.
- 미리보기: `START TRANSACTION READ ONLY` → `SELECT * ... LIMIT n+1` → 항상 `ROLLBACK`. 한도 1..100(다른 어댑터와 동일). 날짜는 `dateStrings`로 서버 문자열 그대로.
- 타임아웃/취소: `timeoutMs`가 `connectTimeout`·`queryTimeout`이 된다. 취소·타임아웃이면 `destroy()`로 즉시 끊고(진행 중 쿼리 해제), 취소 후 늦게 연결된 커넥션은 SQL 없이 파괴. 드라이버 오류는 `ConnectionFailedError`/`QueryFailedError`로 비밀번호를 마스킹하고 `causeCode`에 `ER_ACCESS_DENIED_ERROR` 같은 드라이버 코드를 남긴다.

## 객체 id (object_key로 저장되므로 유일해야 함)
`schema:s`, `table:s.t`(테이블·뷰 공통, 다른 어댑터와 동일), `column:s.t.c`, `sequence|procedure|function|trigger:s.n`, `pk:s.t.PRIMARY`, `fk:s.t.name`, `idx:s.t.name`. 세그먼트 이스케이프는 기존 어댑터와 같다(`~` + 바이트 hex). `public` 생략 같은 기본 스키마 규칙은 없다.
- 프로시저와 함수는 이름 공간이 분리돼 같은 이름이 가능 → kind 접두사로 구분. 트리거 이름은 스키마 안에서 유일.
- PK 이름은 항상 `PRIMARY`, 인덱스 이름은 테이블 안에서만 유일 → 테이블을 id에 포함. FK는 InnoDB에서 스키마 단위 유일이지만 안전하게 테이블 포함.
- core `assertCollectedMetadata`(모든 어댑터 계약)에 스키마·객체·컬럼·PK·FK·인덱스 id 유일성 단언 추가.

## 행 수
`TABLE_ROWS`를 `rowCount`(추정치)로 쓴다. InnoDB는 샘플링 추정이고 MyISAM/Aria는 정확하다. 뷰·시퀀스는 `undefined`. `UPDATE_TIME`은 마지막 데이터 변경이지 통계 수집 시각이 아니고 `mysql.table_stats`는 읽기 권한과 의미가 불확실하므로 `rowCountAnalyzedAt`은 항상 비운다.

## capability 매트릭스
`DbAdapterCapabilities.supportedVersions`(문서용, 강제 안 함)를 추가. `capabilityMatrix.ts`가 레지스트리에서 매트릭스를 만들고 `docs/capability-matrix.md` 전체를 렌더링한다. 테스트가 파일과 코드 출력을 문자열 비교하므로 어긋나면 실패한다(재생성: `UPDATE_CAPABILITY_MATRIX=1 npm test -w @gptdba/adapters`).
버전 가정(SQL 기준): Oracle 18c+ (`v$version.banner_full`이 18c부터라 12c는 getServerInfo/collect 실패), PostgreSQL 11+ (`routines`의 PROCEDURE), MariaDB 10.3+ (SEQUENCE; 이전 버전은 시퀀스 없이 나머지 수집). MariaDB 트리거 DDL은 지원, PostgreSQL 트리거 DDL은 미지원.

## 다른 어댑터 id 유일성 점검 결과
- 계약 단언은 Oracle·PostgreSQL 모의 픽스처와 PostgreSQL 실 DB에서 통과한다.
- PostgreSQL 오버로드 함수(`function:s.f`)와 서로 다른 테이블의 같은 이름 트리거(`trigger:s.n`)는 중복 id를 내지 않고 **하나로 합쳐진다**(첫 행 유지). 충돌은 없지만 오버로드가 한 객체로 보인다.
- PostgreSQL `fk:schema.constraint`는 제약 이름이 테이블 단위로만 유일해서, 같은 이름의 FK가 다른 테이블에 있으면 컬럼이 섞인 FK 하나로 **잘못 병합**된다(출력 id는 유일하므로 계약 단언으로는 안 잡힌다). 포맷 변경은 overlay key 마이그레이션이 필요해 바꾸지 않았고 `it.fails` 테스트로 표시했다. 후속 이슈 필요: id에 테이블(또는 시그니처)을 넣기.

## 실서버 검증 범위
`.env`의 `GPTDBA_TEST_MARIADB_URL`(MariaDB 11.4.13 dev 서버, 테이블 17개뿐)에 읽기 전용으로만 확인했다: `getServerInfo`, `collect`(스키마·테이블·컬럼·PK·인덱스·행 수 추정), `SHOW CREATE TABLE`, 미리보기(READ ONLY 트랜잭션), 계약 테스트 중 실서버에서 도는 항목(7개 통과). 해당 계정은 `CREATE DATABASE` 권한이 없어 시드 기반 테스트(`mariadbAdapter.integration.test.ts`의 임시 DB `gptdba_test_<rand>`)는 건너뛴다(권한이 있으면 자동 실행, 항상 삭제).
**미검증**: 뷰·시퀀스·프로시저·함수·트리거·FK·복합 PK 수집 결과와 각 `SHOW CREATE`(서버에 해당 객체가 없음), 시퀀스의 `TABLE_TYPE='SEQUENCE'`와 `SYSTEM VERSIONED` 표기, 10.3 미만과 MySQL 호환성, `ssl: true`, 취소 시 `destroy()`의 실제 동작. 모의 드라이버 단위 테스트로만 커버한다.

> 갱신(GPTWEB-35): PostgreSQL FK/오버로드/트리거 id 충돌은 id 형식 변경으로 해결됐다. `gptweb-35-postgres-object-ids.md` 참고. 위 `it.fails`는 일반 테스트가 되었다.
