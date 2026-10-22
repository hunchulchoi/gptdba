import type { ConnectionRecord, ConnectionSpec, Credentials } from "@gptdba/core";

/**
 * Driver-facing settings of a stored connection. `options` also holds app settings (index exclusions); only plain
 * string/number/boolean values are non-secret driver options, everything else stays on the server.
 */
export function specFor(record: Pick<ConnectionRecord, "host" | "port" | "databaseName" | "options">): ConnectionSpec {
  const options: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(record.options ?? {})) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      options[key] = value;
    }
  }
  return { host: record.host, port: record.port, database: record.databaseName, ...(Object.keys(options).length > 0 ? { options } : {}) };
}

export function credentialsFor(record: Pick<ConnectionRecord, "username">, password: string | null): Credentials {
  return { username: record.username, password: password ?? "" };
}
