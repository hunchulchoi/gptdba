export interface Closable {
  close(): Promise<unknown>;
}

export interface ShutdownOptions {
  proc?: { on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown };
  exit?: (code: number) => void;
  deadlineMs?: number;
}

/** Installs SIGTERM/SIGINT handlers that close the app within a bounded deadline, once. */
export function installShutdown(app: Closable, options: ShutdownOptions = {}): void {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const deadlineMs = options.deadlineMs ?? 10_000;
  let shuttingDown = false;

  const handler = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deadlineMs);
    });
    const closed = app.close().then(
      () => "closed" as const,
      () => "failed" as const,
    );
    void Promise.race([closed, deadline]).then((outcome) => {
      clearTimeout(timer);
      exit(outcome === "closed" ? 0 : 1);
    });
  };

  proc.on("SIGTERM", handler);
  proc.on("SIGINT", handler);
}
