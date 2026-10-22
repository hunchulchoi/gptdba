-- GPTWEB-22 acceptance fixture, Oracle (NOT VERIFIED: no Oracle server was available when this was written). ${S} = throwaway user/schema.
-- Run as a user that may create users (or create the objects in an existing test schema and set ${S} to it).
-- Table `orders` (lower case) next to `Orders`: names differing only by case must stay distinct objects (MariaDB needs lower_case_table_names=0).
-- Statements are separated by a line that is exactly `-- /`. Same conceptual model as postgres.sql / mariadb.sql.
-- Every identifier is quoted so the case matches the other databases (unquoted names would be upper-cased by Oracle).
CREATE USER "${S}" IDENTIFIED BY "Gptdba_Acc_1" QUOTA UNLIMITED ON USERS
-- /
GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE, CREATE TRIGGER TO "${S}"
-- /
CREATE TABLE "${S}"."customers" ("id" NUMBER(10) PRIMARY KEY, "name" VARCHAR2(100) NOT NULL, "email" VARCHAR2(200) NOT NULL, CONSTRAINT "customers_email_uq" UNIQUE ("email"))
-- /
COMMENT ON TABLE "${S}"."customers" IS 'Customer master'
-- /
COMMENT ON COLUMN "${S}"."customers"."name" IS '고객 이름'
-- /
CREATE TABLE "${S}"."Orders" ("tenant_id" NUMBER(10) NOT NULL, "order_no" NUMBER(10) NOT NULL, "CustomerId" NUMBER(10) NOT NULL, "status" VARCHAR2(20), "createdAt" TIMESTAMP, PRIMARY KEY ("tenant_id", "order_no"), CONSTRAINT "orders_customer_fk" FOREIGN KEY ("CustomerId") REFERENCES "${S}"."customers" ("id"))
-- /
COMMENT ON TABLE "${S}"."Orders" IS '주문 헤더'
-- /
CREATE TABLE "${S}"."OrderItems" ("tenant_id" NUMBER(10) NOT NULL, "order_no" NUMBER(10) NOT NULL, "line_no" NUMBER(10) NOT NULL, "ProductName" VARCHAR2(100), "qty" NUMBER(10), PRIMARY KEY ("tenant_id", "order_no", "line_no"), CONSTRAINT "orderitems_order_fk" FOREIGN KEY ("tenant_id", "order_no") REFERENCES "${S}"."Orders" ("tenant_id", "order_no"))
-- /
CREATE TABLE "${S}"."categories" ("id" NUMBER(10) PRIMARY KEY, "parent_id" NUMBER(10), "name" VARCHAR2(100), CONSTRAINT "categories_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "${S}"."categories" ("id"))
-- /
CREATE TABLE "${S}"."orders" ("id" NUMBER(10) PRIMARY KEY, "memo" VARCHAR2(200))
-- /
CREATE TABLE "${S}"."audit_log" ("id" NUMBER(10) PRIMARY KEY, "message" VARCHAR2(200))
-- /
CREATE TABLE "${S}"."Order Notes" ("id" NUMBER(10) PRIMARY KEY, "note" VARCHAR2(200))
-- /
CREATE INDEX "${S}"."orders_customer_status_ix" ON "${S}"."Orders" ("CustomerId", "status")
-- /
CREATE INDEX "${S}"."customers_upper_email_ix" ON "${S}"."customers" (UPPER("email"))
-- /
CREATE VIEW "${S}"."customer_orders" AS SELECT c."id" AS "customer_id", c."name", o."order_no" FROM "${S}"."customers" c JOIN "${S}"."Orders" o ON o."CustomerId" = c."id"
-- /
CREATE SEQUENCE "${S}"."order_seq"
-- /
CREATE FUNCTION "${S}"."order_total"(p_tenant IN NUMBER, p_order IN NUMBER) RETURN NUMBER IS BEGIN RETURN p_tenant + p_order; END;
-- /
CREATE PROCEDURE "${S}"."refresh_stats" IS BEGIN NULL; END;
-- /
CREATE TRIGGER "${S}"."orders_bi" BEFORE INSERT ON "${S}"."Orders" FOR EACH ROW BEGIN :NEW."status" := NVL(:NEW."status", 'new'); END;
-- /
CREATE PACKAGE "${S}"."order_pkg" AS FUNCTION version_no RETURN NUMBER; END "order_pkg";
-- /
CREATE PACKAGE BODY "${S}"."order_pkg" AS FUNCTION version_no RETURN NUMBER IS BEGIN RETURN 1; END; END "order_pkg";
-- /
INSERT INTO "${S}"."customers" VALUES (1, 'alpha', 'a@example.com')
-- /
INSERT INTO "${S}"."customers" VALUES (2, 'beta', 'b@example.com')
-- /
COMMIT
-- /
BEGIN DBMS_STATS.GATHER_TABLE_STATS('${S}', 'customers'); END;
