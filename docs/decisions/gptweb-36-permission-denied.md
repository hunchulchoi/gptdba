# GPTWEB-36: PERMISSION_DENIED error

## Problem

On a real MariaDB 11.4 server, `getObjectSource` on `mysql.user` without privilege failed with `QUERY_FAILED`, causeCode
`ER_TABLEACCESS_DENIED_ERROR` and the raw driver text (`SHOW command denied to user 'oksung-demo'@'192.168.96.1' ...`).
That leaked the account and an internal IP, and the UI could not tell a permission problem from any other failure.

## Decision

`PermissionDeniedError` (`code: "PERMISSION_DENIED"`, `packages/core/src/errors.ts`):

| Field | Meaning |
| --- | --- |
| `message` | fixed English constant; never contains driver text |
| `messageKey` | `errors.permissionDenied` (i18n key for the UI) |
| `operation` | `source` / `preview` / `collect` / `connect` |
| `objectRef` | `{schemaName, objectName, objectKind, signature?}` copied from the REQUEST, never parsed from a message |
| `causeCode` | driver code (`ER_TABLEACCESS_DENIED_ERROR`, `42501`, `ORA-01031`) |
| `mayBeMissing` | `true` when the code cannot tell "no privilege" from "does not exist" |
| diagnostics | redacted driver text, kept OUTSIDE the error in a WeakMap; read with `getDiagnostic(error)` (server logs only) |

Adapters call `classifyDriverError(error, {adapterId, rules, operation, objectRef, redaction, phase})`. The code tables
(`DriverErrorRules`: permission / ambiguous / auth / notFound / extract) are owned and exported by each adapter
(`MARIADB_ERROR_RULES`, `POSTGRES_ERROR_RULES`, `ORACLE_ERROR_RULES`); core has no per-database knowledge.

All driver-facing errors (`ConnectionFailedError`, `QueryFailedError`, `PermissionDeniedError`) use fixed public messages
with a `messageKey` (`errors.connectionFailed`, `errors.authenticationFailed`, `errors.queryFailed`,
`errors.permissionDenied`), never set `cause`, and keep only `causeCode`. Authentication failures (MariaDB 1045, PG
28P01/28000, ORA-01017) are `CONNECTION_FAILED` with `errors.authenticationFailed`. `testConnection` returns the public
message. Diagnostics are redacted (secrets, `'user'@'host'`, IPv4/IPv6, the spec host, the account name). Preview requests carry no object kind, so their `objectRef.objectKind` is `"table"` (`previewObjectRef`).

Server: `PERMISSION_DENIED` -> HTTP 403 `{code, message}` (safe message only).

`resolveObjectRef(metadata, objectId)` / `schemaNameOf(object, metadata)` resolve the real schema name through
`metadata.schemas`; ids escape characters (`oksung-demo` -> `~oksung~2Ddemo`), so ids must never be parsed for names.

## Driver codes

| Database | PERMISSION_DENIED | Authentication (CONNECTION_FAILED) | Not classified (QUERY_FAILED) |
| --- | --- | --- | --- |
| MariaDB | errno 1142 `ER_TABLEACCESS_DENIED_ERROR`, 1143 `ER_COLUMNACCESS_DENIED_ERROR`, 1044 `ER_DBACCESS_DENIED_ERROR`, 1227 `ER_SPECIFIC_ACCESS_DENIED_ERROR`, 1370 `ER_PROCACCESS_DENIED_ERROR`; also a NULL body from `SHOW CREATE PROCEDURE/FUNCTION/TRIGGER` (the server returns NULL without the privilege) | 1045 `ER_ACCESS_DENIED_ERROR` (wrong credentials) | everything else |
| PostgreSQL | SQLSTATE 42501 `insufficient_privilege` | 28P01, 28000 | everything else |
| Oracle | ORA-01031, ORA-01039, ORA-31603 (`mayBeMissing`) | ORA-01017 | ORA-00942 and everything else |

Oracle errors are read from `code`, `errorNum` or the `ORA-nnnnn` message prefix.

During the connect phase a permission code (e.g. MariaDB 1044 when the account may not use the configured database) is
still `PERMISSION_DENIED` with `operation: "connect"`; other connect failures stay `CONNECTION_FAILED`.

## Oracle ambiguity

- ORA-31603 (DBMS_METADATA: "object not found in schema") is raised both for a missing object and for a caller without
  `SELECT_CATALOG_ROLE`/object access. Decision: classify as `PERMISSION_DENIED` with `mayBeMissing: true`; the UI should
  say "no permission, or the object no longer exists". The alternative (QUERY_FAILED) hides a common privilege problem.
- ORA-00942 (table or view does not exist) is ambiguous for the same reason (Oracle hides objects the user cannot see), but
  it is also the generic "dropped since last collect" and typo error. No clear rule distinguishes them, so it stays
  `QUERY_FAILED` (a NotFound-style failure). Revisit if the UI needs it.

## Logging rule

`message`, `toJSON()` and API bodies are safe to expose. `getDiagnostic(error)` (redacted driver text; object names may remain) must only go to server logs, never to API responses, UI or stored records.
