import type { HealthDbConnected } from "@gptdba/core";

/** Port: checks the application database. Rejects when it is unreachable. */
export interface HealthProbe {
  check(): Promise<HealthDbConnected>;
}
