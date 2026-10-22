import { MetadataStore, ProfileMetadataStores } from "./metadataStore";

/**
 * Lets synchronous wiring (e.g. extension activation) hand out stores before the real backend
 * is chosen. Every call waits for `ready`; if it rejects, the calls reject with that error.
 */
export class DeferredProfileMetadataStores implements ProfileMetadataStores {
  private readonly cache = new Map<string, MetadataStore>();

  constructor(private readonly ready: Promise<ProfileMetadataStores>) {
    // Avoid an unhandled rejection when nothing has called yet.
    ready.catch(() => undefined);
  }

  forProfile(profileId: string): MetadataStore {
    let store = this.cache.get(profileId);
    if (!store) {
      store = new Proxy({} as MetadataStore, {
        get: (_target, property) => {
          if (property === "then") {
            return undefined;
          }

          return async (...args: unknown[]) => {
            const target = (await this.ready).forProfile(profileId) as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
            return target[property](...args);
          };
        },
      });
      this.cache.set(profileId, store);
    }

    return store;
  }
}
