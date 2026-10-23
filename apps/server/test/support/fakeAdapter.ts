import {
  ConnectionSpec,
  ConnectionTestResult,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  DbAdapterCapabilities,
  DbObjectSourceRequest,
  OperationContext,
  ServerInfo,
  TableDataPreview,
  TableDataPreviewRequest,
} from "@gptdba/core";
import { generatedMetadata } from "./metadata";

export interface Call<T = unknown> {
  spec: ConnectionSpec;
  credentials: Credentials;
  ctx?: OperationContext;
  request?: T;
}

/** A DatabaseAdapter whose every operation can be replaced per test. */
export class FakeAdapter implements DatabaseAdapter {
  readonly displayName = "Fake";
  readonly connectionForm = { defaultPort: 5432, databaseLabel: "데이터베이스" };
  capabilities: DbAdapterCapabilities = {
    objectKinds: ["table", "view"],
    sourceKinds: ["table", "view"],
    dataPreview: true,
    foreignKeys: true,
    indexes: true,
    dependencies: { catalog: ["view"], parsed: ["function"] },
  };
  collectCalls: Call[] = [];
  testCalls: Call[] = [];
  sourceCalls: Call<DbObjectSourceRequest>[] = [];
  previewCalls: Call<TableDataPreviewRequest>[] = [];
  active = 0;
  peak = 0;

  onCollect: (call: Call) => Promise<DatabaseMetadata> = async () => generatedMetadata(4);
  onTest: (call: Call) => Promise<ConnectionTestResult> = async () => ({ ok: true, message: "Connection successful" });
  onServerInfo: (call: Call) => Promise<ServerInfo> = async () => ({ adapterId: this.id, version: "99.1" });
  onSource: (call: Call<DbObjectSourceRequest>) => Promise<string> = async (call) => `CREATE ${call.request?.objectKind} ${call.request?.schemaName}.${call.request?.objectName};`;
  onPreview: (call: Call<TableDataPreviewRequest>) => Promise<TableDataPreview> = async (call) => ({ columns: ["id"], rows: [["1"]], limit: call.request?.limit ?? 0, truncated: false });

  constructor(readonly id = "fake") {}

  async testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult> {
    const call = { spec, credentials, ctx };
    this.testCalls.push(call);
    return this.onTest(call);
  }
  async getServerInfo(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ServerInfo> {
    return this.onServerInfo({ spec, credentials, ctx });
  }
  async collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    const call = { spec, credentials, ctx };
    this.collectCalls.push(call);
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      return await this.onCollect(call);
    } finally {
      this.active -= 1;
    }
  }
  async getObjectSource(spec: ConnectionSpec, credentials: Credentials, request: DbObjectSourceRequest, ctx?: OperationContext): Promise<string> {
    const call = { spec, credentials, ctx, request };
    this.sourceCalls.push(call);
    return this.onSource(call);
  }
  async previewData(spec: ConnectionSpec, credentials: Credentials, request: TableDataPreviewRequest, ctx?: OperationContext): Promise<TableDataPreview> {
    const call = { spec, credentials, ctx, request };
    this.previewCalls.push(call);
    return this.onPreview(call);
  }
}

/** A promise settled from outside, to hold an adapter call open. */
export function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("until: condition not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
