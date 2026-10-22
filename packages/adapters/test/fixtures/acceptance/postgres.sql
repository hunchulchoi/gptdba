-- GPTWEB-22 acceptance fixture, PostgreSQL. ${S} = throwaway schema, ${S}_b = second schema (same table name `customers`).
-- Table `orders` (lower case) next to `Orders`: names differing only by case must stay distinct objects (MariaDB needs lower_case_table_names=0).
-- Statements are separated by a line that is exactly `-- /`. Same conceptual model as mariadb.sql / oracle.sql.
create schema ${S}
-- /
create schema ${S}_b
-- /
create table ${S}.customers (id integer primary key, name text not null, email text not null, constraint customers_email_uq unique (email))
-- /
comment on table ${S}.customers is 'Customer master'
-- /
comment on column ${S}.customers.name is '고객 이름'
-- /
create table ${S}."Orders" (tenant_id integer not null, order_no integer not null, "CustomerId" integer not null, status text, "createdAt" timestamp, primary key (tenant_id, order_no), constraint orders_customer_fk foreign key ("CustomerId") references ${S}.customers (id))
-- /
comment on table ${S}."Orders" is '주문 헤더'
-- /
create table ${S}."OrderItems" (tenant_id integer not null, order_no integer not null, line_no integer not null, "ProductName" text, qty integer, primary key (tenant_id, order_no, line_no), constraint orderitems_order_fk foreign key (tenant_id, order_no) references ${S}."Orders" (tenant_id, order_no))
-- /
create table ${S}.categories (id integer primary key, parent_id integer, name text, constraint categories_parent_fk foreign key (parent_id) references ${S}.categories (id))
-- /
create table ${S}.orders (id integer primary key, memo text)
-- /
create table ${S}.audit_log (id integer primary key, message text)
-- /
create table ${S}."Order Notes" (id integer primary key, note text)
-- /
create index orders_customer_status_ix on ${S}."Orders" ("CustomerId", status)
-- /
create index customers_lower_email_ix on ${S}.customers (lower(email))
-- /
create view ${S}.customer_orders as select c.id as customer_id, c.name, o.order_no from ${S}.customers c join ${S}."Orders" o on o."CustomerId" = c.id
-- /
create sequence ${S}.order_seq
-- /
create function ${S}.order_total(p_tenant integer, p_order integer) returns integer language sql as 'select p_tenant + p_order'
-- /
create procedure ${S}.refresh_stats() language sql as 'select 1'
-- /
create function ${S}.orders_bi_fn() returns trigger language plpgsql as $$ begin new.status := coalesce(new.status, 'new'); return new; end $$
-- /
create trigger orders_bi before insert on ${S}."Orders" for each row execute function ${S}.orders_bi_fn()
-- /
create table ${S}_b.customers (id integer primary key, label text)
-- /
insert into ${S}.customers values (1, 'alpha', 'a@example.com'), (2, 'beta', 'b@example.com')
-- /
analyze ${S}.customers
