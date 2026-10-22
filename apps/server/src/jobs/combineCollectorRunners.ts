import type { CollectorRunner } from "./collector";

/**
 * Several services that must run only on the collector-lease holder behave as one runner: activated in order,
 * deactivated/shut down in order with every part attempted even when an earlier one fails (the first error is rethrown).
 */
export function combineCollectorRunners(...parts: CollectorRunner[]): CollectorRunner {
  const all = async (action: (part: CollectorRunner) => Promise<unknown>): Promise<void> => {
    let failure: unknown;
    for (const part of parts) {
      try {
        await action(part);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
  };
  return {
    async activate() {
      let first: unknown;
      for (const part of parts) {
        const result = await part.activate();
        first ??= result;
      }
      return first;
    },
    deactivate: () => all((part) => part.deactivate()),
    shutdown: () => all((part) => part.shutdown()),
  };
}
