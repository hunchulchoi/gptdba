export interface ErdViewState {
  viewport?: { x: number; y: number; zoom: number };
  selected?: string | null;
  positions?: Record<string, { x: number; y: number }>;
  expanded?: Record<string, boolean>;
  hiddenEdgeKinds?: string[];
}

/** One entry per signed-in user and per ERD tab (canonical tab path, which carries the connection id). */
export const erdStateKey = (userId: string, path: string) => `gptdba.erd.${userId}.${path}`;

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

export function loadErdState(userId: string, path: string, storage: Storage | undefined = defaultStorage()): ErdViewState {
  try {
    const raw = storage?.getItem(erdStateKey(userId, path));
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as ErdViewState) : {};
  } catch {
    return {};
  }
}

/** Most recently used ERD views kept per user; older entries are dropped. */
export const ERD_STATE_LIMIT = 50;
const indexKey = (userId: string) => `gptdba.erd.index.${userId}`;

function readIndex(userId: string, storage: Storage | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(indexKey(userId)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function writeIndex(userId: string, index: string[], storage: Storage | undefined): void {
  try {
    storage?.setItem(indexKey(userId), JSON.stringify(index));
  } catch {
    // ignore
  }
}

export function saveErdState(userId: string, path: string, state: ErdViewState, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) {
    return;
  }
  let index = [...readIndex(userId, storage).filter((p) => p !== path), path];
  const evict = (count: number) => {
    for (const old of index.slice(0, count)) {
      try {
        storage.removeItem(erdStateKey(userId, old));
      } catch {
        // ignore
      }
    }
    index = index.slice(count);
  };
  if (index.length > ERD_STATE_LIMIT) {
    evict(index.length - ERD_STATE_LIMIT);
  }
  const value = JSON.stringify(state);
  try {
    storage.setItem(erdStateKey(userId, path), value);
  } catch {
    // Full: make room by dropping the older half once, then try again.
    evict(Math.floor(index.length / 2));
    try {
      storage.setItem(erdStateKey(userId, path), value);
    } catch {
      index = index.filter((p) => p !== path);
    }
  }
  writeIndex(userId, index, storage);
}

export function forgetErdState(userId: string, path: string, storage: Storage | undefined = defaultStorage()): void {
  try {
    storage?.removeItem(erdStateKey(userId, path));
    const index = readIndex(userId, storage);
    if (index.includes(path)) {
      writeIndex(userId, index.filter((p) => p !== path), storage);
    }
  } catch {
    // ignore
  }
}
