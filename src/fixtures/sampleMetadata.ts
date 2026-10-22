import { DatabaseMetadata } from "../domain/types";

export const sampleMetadata: DatabaseMetadata = {
  catalog: { id: "catalog:shop", name: "shop" },
  schemas: [{ id: "schema:public", catalogId: "catalog:shop", name: "public" }],
  objects: [
    { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers users members email status" },
    { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders purchases customer status total amount" },
    { id: "table:order_items", schemaId: "schema:public", name: "order_items", kind: "table", searchText: "order items products quantity unit price" },
    { id: "table:products", schemaId: "schema:public", name: "products", kind: "table", searchText: "products catalog sku price inventory" }
  ],
  columns: [
    { id: "column:customers.id", tableId: "table:customers", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "customers id primary key" },
    { id: "column:customers.email", tableId: "table:customers", name: "email", ordinal: 2, dataType: "text", nullable: false, searchText: "customer email address" },
    { id: "column:orders.id", tableId: "table:orders", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "orders id primary key" },
    { id: "column:orders.customer_id", tableId: "table:orders", name: "customer_id", ordinal: 2, dataType: "integer", nullable: false, searchText: "orders customer foreign key" },
    { id: "column:orders.total_amount", tableId: "table:orders", name: "total_amount", ordinal: 3, dataType: "numeric", nullable: false, searchText: "order total amount money" },
    { id: "column:order_items.order_id", tableId: "table:order_items", name: "order_id", ordinal: 1, dataType: "integer", nullable: false, searchText: "order items order foreign key" },
    { id: "column:order_items.product_id", tableId: "table:order_items", name: "product_id", ordinal: 2, dataType: "integer", nullable: false, searchText: "order items product foreign key" },
    { id: "column:products.id", tableId: "table:products", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "products id primary key" }
  ],
  primaryKeys: [
    { id: "pk:customers", tableId: "table:customers", columnIds: ["column:customers.id"], name: "customers_pkey" },
    { id: "pk:orders", tableId: "table:orders", columnIds: ["column:orders.id"], name: "orders_pkey" },
    { id: "pk:products", tableId: "table:products", columnIds: ["column:products.id"], name: "products_pkey" }
  ],
  foreignKeys: [
    { id: "fk:orders.customers", name: "orders_customer_id_fkey", sourceTableId: "table:orders", sourceColumnIds: ["column:orders.customer_id"], targetTableId: "table:customers", targetColumnIds: ["column:customers.id"] },
    { id: "fk:order_items.orders", name: "order_items_order_id_fkey", sourceTableId: "table:order_items", sourceColumnIds: ["column:order_items.order_id"], targetTableId: "table:orders", targetColumnIds: ["column:orders.id"] },
    { id: "fk:order_items.products", name: "order_items_product_id_fkey", sourceTableId: "table:order_items", sourceColumnIds: ["column:order_items.product_id"], targetTableId: "table:products", targetColumnIds: ["column:products.id"] }
  ],
  indexes: []
};
