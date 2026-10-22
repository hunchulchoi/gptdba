-- GPTWEB-22 acceptance fixture, MariaDB. ${S} = throwaway database (database-as-schema), ${S}_b = second database (same table name `customers`).
-- Table `orders` (lower case) next to `Orders`: names differing only by case must stay distinct objects (MariaDB needs lower_case_table_names=0).
-- Statements are separated by a line that is exactly `-- /`. Same conceptual model as postgres.sql / oracle.sql.
CREATE DATABASE `${S}` CHARACTER SET utf8mb4
-- /
CREATE DATABASE `${S}_b` CHARACTER SET utf8mb4
-- /
CREATE TABLE `${S}`.`customers` (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL COMMENT '고객 이름', email VARCHAR(200) NOT NULL, CONSTRAINT customers_email_uq UNIQUE (email)) ENGINE=InnoDB COMMENT='Customer master'
-- /
CREATE TABLE `${S}`.`Orders` (tenant_id INT NOT NULL, order_no INT NOT NULL, `CustomerId` INT NOT NULL, status VARCHAR(20), `createdAt` DATETIME, PRIMARY KEY (tenant_id, order_no), CONSTRAINT orders_customer_fk FOREIGN KEY (`CustomerId`) REFERENCES `${S}`.`customers` (id)) ENGINE=InnoDB COMMENT='주문 헤더'
-- /
CREATE TABLE `${S}`.`OrderItems` (tenant_id INT NOT NULL, order_no INT NOT NULL, line_no INT NOT NULL, `ProductName` VARCHAR(100), qty INT, PRIMARY KEY (tenant_id, order_no, line_no), CONSTRAINT orderitems_order_fk FOREIGN KEY (tenant_id, order_no) REFERENCES `${S}`.`Orders` (tenant_id, order_no)) ENGINE=InnoDB
-- /
CREATE TABLE `${S}`.`categories` (id INT PRIMARY KEY, parent_id INT, name VARCHAR(100), CONSTRAINT categories_parent_fk FOREIGN KEY (parent_id) REFERENCES `${S}`.`categories` (id)) ENGINE=InnoDB
-- /
CREATE TABLE `${S}`.`orders` (id INT PRIMARY KEY, memo VARCHAR(200)) ENGINE=InnoDB
-- /
CREATE TABLE `${S}`.`audit_log` (id INT PRIMARY KEY, message VARCHAR(200)) ENGINE=InnoDB
-- /
CREATE TABLE `${S}`.`Order Notes` (id INT PRIMARY KEY, note VARCHAR(200)) ENGINE=InnoDB
-- /
CREATE INDEX orders_customer_status_ix ON `${S}`.`Orders` (`CustomerId`, status)
-- /
CREATE VIEW `${S}`.`customer_orders` AS SELECT c.id AS customer_id, c.name, o.order_no FROM `${S}`.`customers` c JOIN `${S}`.`Orders` o ON o.`CustomerId` = c.id
-- /
CREATE SEQUENCE `${S}`.`order_seq`
-- /
CREATE FUNCTION `${S}`.`order_total`(p_tenant INT, p_order INT) RETURNS INT DETERMINISTIC RETURN p_tenant + p_order
-- /
CREATE PROCEDURE `${S}`.`refresh_stats`() BEGIN SELECT 1; END
-- /
CREATE TRIGGER `${S}`.`orders_bi` BEFORE INSERT ON `${S}`.`Orders` FOR EACH ROW SET NEW.status = COALESCE(NEW.status, 'new')
-- /
CREATE TABLE `${S}_b`.`customers` (id INT PRIMARY KEY, label VARCHAR(100)) ENGINE=InnoDB
-- /
INSERT INTO `${S}`.`customers` VALUES (1, 'alpha', 'a@example.com'), (2, 'beta', 'b@example.com')
-- /
ANALYZE TABLE `${S}`.`customers`
