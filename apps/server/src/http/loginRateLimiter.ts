export interface LoginRateLimiterOptions {
  /** Failures allowed per key inside the window before it blocks. */
  maxFailures?: number;
  windowMs?: number;
  /** Hard bound on tracked keys so a spray of random logins cannot grow memory. */
  maxEntries?: number;
  now?: () => number;
}

interface Entry {
  failures: number;
  firstAt: number;
}

export interface RateVerdict {
  blocked: boolean;
  retryAfterSeconds: number;
}

/** In-memory sliding-ish window per key (one process). A multi-instance deployment needs a shared store: see the ADR. */
export class LoginRateLimiter {
  private readonly entries = new Map<string, Entry>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Blocked when ANY of the keys is over its limit. */
  check(keys: string[]): RateVerdict {
    const at = this.now();
    let retry = 0;
    for (const key of keys) {
      const entry = this.live(key, at);
      if (entry && entry.failures >= this.maxFailures) {
        retry = Math.max(retry, Math.ceil((entry.firstAt + this.windowMs - at) / 1000));
      }
    }
    return { blocked: retry > 0, retryAfterSeconds: retry };
  }

  /**
   * Atomically claims one attempt on every key BEFORE the password is checked: concurrent requests cannot all slip
   * under the limit while earlier ones are still hashing. When any key is over its limit nothing is counted.
   * Call `refund` after a success.
   */
  reserve(keys: string[]): RateVerdict {
    const verdict = this.check(keys);
    if (!verdict.blocked) {
      this.fail(keys);
    }
    return verdict;
  }

  refund(keys: string[]): void {
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) {
        entry.failures -= 1;
        if (entry.failures <= 0) {
          this.entries.delete(key);
        }
      }
    }
  }

  fail(keys: string[]): void {
    const at = this.now();
    for (const key of keys) {
      const entry = this.live(key, at);
      if (entry) {
        entry.failures += 1;
      } else {
        this.make_room(at);
        this.entries.set(key, { failures: 1, firstAt: at });
      }
    }
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  private live(key: string, at: number): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && at - entry.firstAt >= this.windowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private make_room(at: number): void {
    if (this.entries.size < this.maxEntries) {
      return;
    }
    for (const [key, entry] of this.entries) {
      if (at - entry.firstAt >= this.windowMs) {
        this.entries.delete(key);
      }
    }
    // Still full: evict the oldest insertions (Map keeps insertion order).
    for (const key of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) {
        break;
      }
      this.entries.delete(key);
    }
  }
}
