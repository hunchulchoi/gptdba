import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { MariadbAdapter } from "../src/mariadbAdapter";
import { MARIADB_PASSWORD, fakeMariadbFactory, mariadbProbe } from "./support/fakeMariadb";

describeDatabaseAdapterContract(
  "MariaDB (mocked driver)",
  (scenario) => new MariadbAdapter({ createConnection: fakeMariadbFactory(scenario) }),
  {
    spec: { host: "db.local", port: 3306, database: "shop" },
    credentials: { username: "app", password: MARIADB_PASSWORD },
    scenarios: { unreachable: true, hang: true, queryFails: true, hangQuery: true, lateConnect: true, permissionDenied: true },
    probe: mariadbProbe,
    expectedObjectIds: [
      "table:shop.orders",
      "table:shop.customers",
      "table:shop.order_summary",
      "sequence:shop.order_seq",
      "procedure:shop.refresh_orders",
      "function:shop.calc_total",
      "procedure:shop.same_name",
      "function:shop.same_name",
      "trigger:shop.orders_bi",
    ],
    sourceRequest: { schemaName: "shop", objectName: "orders", objectKind: "table" },
    previewRequest: { schemaName: "shop", tableName: "customers", limit: 3 },
  },
);
