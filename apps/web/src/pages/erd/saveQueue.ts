interface Slot<T> {
  running: boolean;
  pending: T | undefined;
}

/**
 * One request in flight per key; changes made meanwhile are merged and sent after it finishes, so responses are applied
 * in order and an older save can never land after a newer one. Lives outside React so it spans remounts.
 */
export function createSaveQueue<T>(merge: (older: T, newer: T) => T) {
  const slots = new Map<string, Slot<T>>();
  const run = async (key: string, slot: Slot<T>, patch: T, send: (p: T) => Promise<unknown>): Promise<void> => {
    slot.running = true;
    try {
      await send(patch);
    } catch {
      // the sender reports its own failures
    }
    const next = slot.pending;
    slot.pending = undefined;
    if (next !== undefined) {
      await run(key, slot, next, send);
    } else {
      slot.running = false;
      slots.delete(key);
    }
  };
  return {
    enqueue(key: string, patch: T, send: (p: T) => Promise<unknown>): void {
      const slot = slots.get(key) ?? { running: false, pending: undefined };
      slots.set(key, slot);
      if (slot.running) {
        slot.pending = slot.pending === undefined ? patch : merge(slot.pending, patch);
      } else {
        void run(key, slot, patch, send);
      }
    },
  };
}
