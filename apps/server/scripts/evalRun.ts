/** An expected, explained stop of the evaluation (missing setting, incomplete embedding): exit code 2. */
export class EvalAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalAbort";
  }
}

/**
 * Runs `work`; cleanups it registers run afterwards in reverse order whatever happened (so a throwaway schema is always
 * dropped: nothing in `work` may call `process.exit`). Returns the exit code instead of exiting: 0 ok, 2 `EvalAbort`
 * (its message is printed), 1 anything else (only the error name is printed).
 */
export async function runWithCleanup(work: (onCleanup: (fn: () => Promise<void>) => void) => Promise<void>, out: { error(message: string): void } = console): Promise<number> {
  const cleanups: (() => Promise<void>)[] = [];
  let code = 0;
  try {
    await work((fn) => void cleanups.push(fn));
  } catch (error) {
    if (error instanceof EvalAbort) {
      out.error(error.message);
      code = 2;
    } else {
      out.error(error instanceof Error ? `${error.name}: eval failed` : "eval failed");
      code = 1;
    }
  }
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
  return code;
}
