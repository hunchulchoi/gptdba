import { describe, expect, it } from "vitest";
import { SENSITIVE_CATEGORIES, SENSITIVE_CATEGORY_LABELS, detectSensitiveColumn, tokenizeColumnName } from "../src/domain/sensitiveDetection";
import type { SensitiveCategory } from "../src/api/contracts";

type Case = [name: string, expected: SensitiveCategory, confidence: "high" | "medium", extra?: { dataType?: string; comment?: string; teamComment?: string; object?: string }];

const detect = (name: string, extra: { dataType?: string; comment?: string; teamComment?: string; object?: string } = {}) =>
  detectSensitiveColumn(
    { name, ...(extra.dataType === undefined ? {} : { dataType: extra.dataType }), ...(extra.comment === undefined ? {} : { comment: extra.comment }), ...(extra.teamComment === undefined ? {} : { teamComment: extra.teamComment }) },
    extra.object === undefined ? undefined : { name: extra.object },
  );

describe("tokenizeColumnName", () => {
  it("splits snake_case, camelCase, digits and acronyms into lowercase tokens", () => {
    expect(tokenizeColumnName("custPhoneNo")).toEqual(["cust", "phone", "no"]);
    expect(tokenizeColumnName("CUST_HP_NO")).toEqual(["cust", "hp", "no"]);
    expect(tokenizeColumnName("addr1")).toEqual(["addr", "1"]);
    expect(tokenizeColumnName("userIPAddress")).toEqual(["user", "ip", "address"]);
    expect(tokenizeColumnName("e-mail.addr")).toEqual(["e", "mail", "addr"]);
  });
});

describe("detectSensitiveColumn: positives", () => {
  const positives: Case[] = [
    // resident_id
    ["jumin_no", "resident_id", "high"],
    ["JUMIN_NO", "resident_id", "high", { dataType: "VARCHAR2(13)" }],
    ["juminNo", "resident_id", "high"],
    ["rrn", "resident_id", "high"],
    ["ssn", "resident_id", "high"],
    ["resident_no", "resident_id", "high"],
    ["reg_no", "resident_id", "medium", { object: "customer" }],
    ["cust_reg_no", "resident_id", "medium"],
    ["no1", "resident_id", "high", { comment: "주민등록번호 앞자리" }],
    ["frgn_no", "resident_id", "high", { comment: "외국인등록번호" }],
    // phone
    ["cust_hp_no", "phone", "high"],
    ["phone_number", "phone", "high"],
    ["mobile", "phone", "high"],
    ["tel_no", "phone", "high"],
    ["cellPhone", "phone", "high"],
    ["tel", "phone", "medium"],
    ["hp", "phone", "medium"],
    ["col1", "phone", "high", { comment: "휴대폰 번호" }],
    ["contact", "phone", "high", { comment: "연락처" }],
    ["emp_tel1", "phone", "medium"],
    // email
    ["email", "email", "high"],
    ["e_mail", "email", "high"],
    ["mail_addr", "email", "high"],
    ["userEmailAddress", "email", "high"],
    ["mail", "email", "medium"],
    ["x1", "email", "high", { comment: "이메일 주소" }],
    ["x2", "email", "medium", { comment: "메일" }],
    // bank_account
    ["acct_no", "bank_account", "high"],
    ["account_number", "bank_account", "high"],
    ["bank_acct", "bank_account", "high"],
    ["acct", "bank_account", "medium", { dataType: "varchar(30)" }],
    ["y1", "bank_account", "high", { comment: "환불 계좌" }],
    // card_number
    ["card_no", "card_number", "high"],
    ["card_num", "card_number", "high"],
    ["pan", "card_number", "high"],
    ["cardNumber", "card_number", "high"],
    ["card", "card_number", "medium"],
    ["z1", "card_number", "high", { comment: "카드번호" }],
    // address
    ["address", "address", "high"],
    ["addr1", "address", "high"],
    ["addr_dtl", "address", "high"],
    ["zip_addr", "address", "high"],
    ["road_address", "address", "high"],
    ["zip_code", "address", "medium"],
    ["zip_cd", "address", "medium"],
    ["postcode", "address", "medium"],
    ["a1", "address", "high", { comment: "상세주소" }],
    ["a2", "address", "medium", { comment: "우편번호" }],
    // birth_date
    ["birth", "birth_date", "high"],
    ["birthday", "birth_date", "high"],
    ["dob", "birth_date", "high"],
    ["birth_dt", "birth_date", "high"],
    ["date_of_birth", "birth_date", "high"],
    ["birth_yy", "birth_date", "medium"],
    ["b1", "birth_date", "high", { comment: "생년월일" }],
    // passport / license
    ["passport_no", "passport", "high"],
    ["pspt_no", "passport", "high"],
    ["p1", "passport", "high", { comment: "여권번호" }],
    ["driver_license_no", "driver_license", "high"],
    ["drv_lic_no", "driver_license", "high"],
    ["license_no", "driver_license", "medium"],
    ["l1", "driver_license", "high", { comment: "운전면허번호" }],
    // person_name
    ["cust_nm", "person_name", "medium"],
    ["customer_name", "person_name", "medium"],
    ["emp_name", "person_name", "medium"],
    ["firstName", "person_name", "medium"],
    ["last_name", "person_name", "medium"],
    ["name", "person_name", "medium", { object: "employee" }],
    ["nm", "person_name", "high", { comment: "성명" }],
    ["n1", "person_name", "high", { comment: "고객명" }],
    ["n2", "person_name", "high", { comment: "담당자 이름" }],
    // credential
    ["password", "credential", "high"],
    ["usr_pwd", "credential", "high"],
    ["passwd", "credential", "high"],
    ["api_key", "credential", "high"],
    ["access_token", "credential", "high"],
    ["client_secret", "credential", "high"],
    ["token", "credential", "medium"],
    ["salt", "credential", "medium"],
    ["pw_hash", "credential", "medium"],
    ["c1", "credential", "high", { comment: "비밀번호" }],
    // ip_address
    ["ip_addr", "ip_address", "high"],
    ["client_ip", "ip_address", "high"],
    ["remote_ip", "ip_address", "high"],
    ["ip", "ip_address", "medium"],
    ["reg_ip", "ip_address", "medium"],
    ["i1", "ip_address", "high", { comment: "접속 IP 주소" }],
    // location
    ["latitude", "location", "high"],
    ["longitude", "location", "high"],
    ["gps_x", "location", "high"],
    ["lat", "location", "medium"],
    ["lng", "location", "medium"],
    ["g1", "location", "high", { comment: "위도" }],
    // team description and name evidence
    ["col9", "phone", "high", { teamComment: "고객 휴대폰 번호" }],
  ];

  it.each(positives)("%s -> %s (%s)", (name, category, confidence, extra) => {
    const hit = detect(name, extra);
    expect(hit).toMatchObject({ category, confidence });
    expect(hit?.reasons.length).toBeGreaterThan(0);
  });

  it("has at least 50 positive cases", () => {
    expect(positives.length).toBeGreaterThanOrEqual(50);
  });

  it("explains the match with name: and comment: reasons", () => {
    expect(detect("jumin_no")?.reasons).toEqual(["name:jumin"]);
    expect(detect("acct_no")?.reasons).toEqual(["name:acct_no"]);
    expect(detect("x", { comment: "주민등록번호" })?.reasons).toEqual(["comment:주민등록번호"]);
    expect(detect("jumin_no", { comment: "주민번호" })?.reasons).toEqual(["name:jumin", "comment:주민번호"]);
  });

  it("detects Korean column names", () => {
    expect(detect("전화번호")).toMatchObject({ category: "phone", confidence: "high", reasons: ["name:전화"] });
    expect(detect("주민등록번호")).toMatchObject({ category: "resident_id" });
  });
});

describe("detectSensitiveColumn: negatives", () => {
  const negatives: [string, { dataType?: string; comment?: string; object?: string }?][] = [
    ["id"],
    ["created_at"],
    ["code_nm"],
    ["table_name"],
    ["column_name", { comment: "컬럼 이름" }],
    ["file_name"],
    ["prod_nm", { comment: "상품명" }],
    ["item_name"],
    ["name"],
    ["nm"],
    ["name", { object: "product" }],
    ["name", { object: "emp_dept" }],
    ["phone_yn"],
    ["mobile_yn", { dataType: "char(1)" }],
    ["email_yn"],
    ["tel_cnt"],
    ["card_cnt"],
    ["addr_cd"],
    ["card_type"],
    ["phone_type"],
    ["pwd_flag"],
    ["email_count"],
    ["birth_weight"],
    ["order_cnt"],
    ["status_cd"],
    ["use_yn"],
    ["amount", { dataType: "numeric(10,2)" }],
    ["description"],
    ["telecom"],
    ["span"],
    ["shipping_method"],
    ["ip_count"],
    ["zip_yn"],
    ["tokenizer_version"],
    ["card_company_nm"],
    ["biz_reg_no"],
    ["email", { dataType: "boolean" }],
    ["phone", { dataType: "timestamp" }],
    ["password_changed_at", { dataType: "timestamptz" }],
    ["jumin_no", { dataType: "bit" }],
    ["tel_no", { dataType: "char(1)" }],
    ["mail_box_id"],
    ["web_address"],
    ["host_address"],
    ["account_balance", { dataType: "numeric(18,2)" }],
    ["account_id", { dataType: "bigint" }],
    ["lon_type"],
    ["cust_id"],
    ["post_title"],
    ["cell_style"],
  ];

  it.each(negatives)("%s is not sensitive", (name, extra) => {
    expect(detect(name, extra)).toBeUndefined();
  });

  it("has at least 25 negative cases", () => {
    expect(negatives.length).toBeGreaterThanOrEqual(25);
  });

  it("does not flag generic words in a comment about something else", () => {
    expect(detect("x", { comment: "주문 상태" })).toBeUndefined();
    expect(detect("x", { comment: "사용자 이름" }) ).toMatchObject({ category: "person_name" });
    expect(detect("nm", { comment: "상품 이름" })).toBeUndefined();
    expect(detect("nm", { comment: "코드명" })).toBeUndefined();
  });
});

describe("detectSensitiveColumn: selection", () => {
  it("prefers the higher confidence and then the table order", () => {
    // jumin (resident_id high) beats phone via the comment (medium would not matter) and ties keep table order.
    expect(detect("tel_no", { comment: "주민등록번호" })?.category).toBe("resident_id");
    expect(detect("mail_addr")?.category).toBe("email");
    expect(detect("ip_addr")?.category).toBe("ip_address");
    expect(detect("birth_addr")?.category).toBe("address");
  });

  it("is deterministic and never returns an unknown category", () => {
    for (const name of ["jumin_no", "cust_nm", "zip_cd", "token"]) {
      const a = detect(name);
      expect(detect(name)).toEqual(a);
      expect(SENSITIVE_CATEGORIES).toContain(a?.category);
    }
  });

  it("labels every category in Korean", () => {
    for (const category of SENSITIVE_CATEGORIES) {
      expect(SENSITIVE_CATEGORY_LABELS[category].length).toBeGreaterThan(0);
    }
    expect(SENSITIVE_CATEGORY_LABELS.resident_id).toBe("주민등록번호");
    expect(SENSITIVE_CATEGORIES).toHaveLength(14);
  });

  it("scans 100k columns well under a second budget", () => {
    const names = ["id", "cust_hp_no", "created_at", "addr1", "order_cnt", "memo", "jumin_no", "table_name", "email_yn", "amount", "cust_nm", "zip_cd"];
    const started = performance.now();
    let hits = 0;
    for (let i = 0; i < 100_000; i += 1) {
      const name = `${names[i % names.length]}`;
      if (detectSensitiveColumn({ name, dataType: "varchar(100)", comment: i % 7 === 0 ? "고객 정보" : undefined }, { name: "customer" })) hits += 1;
    }
    const elapsed = performance.now() - started;
    expect(hits).toBeGreaterThan(30_000);
    expect(elapsed).toBeLessThan(2000);
  });
});
