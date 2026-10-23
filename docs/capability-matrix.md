# DB capability matrix

Generated from the adapters' declared `capabilities` (`packages/adapters/src/capabilityMatrix.ts`). Do not edit by hand:
regenerate with `UPDATE_CAPABILITY_MATRIX=1 npm test -w @gptdba/adapters`. A test fails when this file differs from the code.

| Capability | Oracle | PostgreSQL | MariaDB |
| --- | --- | --- | --- |
| Collect: table | yes | yes | yes |
| Collect: view | yes | yes | yes |
| Collect: procedure | yes | yes | yes |
| Collect: function | yes | yes | yes |
| Collect: package | yes | no | no |
| Collect: trigger | yes | yes | yes |
| Collect: sequence | yes | yes | yes |
| DDL source: table | yes | yes | yes |
| DDL source: view | yes | yes | yes |
| DDL source: procedure | yes | yes | yes |
| DDL source: function | yes | yes | yes |
| DDL source: package | yes | no | no |
| DDL source: trigger | yes | no | yes |
| DDL source: sequence | yes | yes | yes |
| Data preview | yes | yes | yes |
| Foreign keys | yes | yes | yes |
| Indexes | yes | yes | yes |
| Dependencies: table | no | catalog | no |
| Dependencies: view | catalog | catalog | parsed |
| Dependencies: procedure | catalog | catalog+parsed | parsed |
| Dependencies: function | catalog | catalog+parsed | parsed |
| Dependencies: package | catalog | no | no |
| Dependencies: trigger | catalog | catalog | catalog |
| Dependencies: sequence | no | no | no |

## Dependencies

`catalog` = the database tracks the dependency (Oracle `ALL_DEPENDENCIES`, PostgreSQL `pg_depend`/`pg_rewrite`/`pg_trigger`).
`parsed` = extracted from the object's definition text; dynamic SQL is missed and a same-named token can be misread, so the UI marks these as estimates.
`catalog+parsed` = catalog where the database records it (PostgreSQL SQL-standard function bodies), parsed otherwise (PL/pgSQL). `no` = not collected.

## Supported versions

Notes only, not enforced at runtime: an unsupported server fails with the driver's own error.

- Oracle: 18c+ (v$version.banner_full is read; 12c and 11g lack it)
- PostgreSQL: 11+ (information_schema.routines reports PROCEDURE from 11; developed against 15)
- MariaDB: 10.3+ (SEQUENCE objects and SHOW CREATE SEQUENCE need 10.3; older servers collect everything else)
