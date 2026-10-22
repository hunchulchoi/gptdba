import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { JsonMetadataStore, writeJsonAtomically } from "./jsonMetadataStore";
import { MetadataStore, ProfileMetadataStores } from "./metadataStore";

/** One `metadata.json` per profile under `<root>/profiles/<safe id>/`. */
export class JsonProfileMetadataStores implements ProfileMetadataStores {
  private readonly cache = new Map<string, MetadataStore>();

  constructor(private readonly rootDirectory: string) {}

  forProfile(profileId: string): MetadataStore {
    let store = this.cache.get(profileId);
    if (!store) {
      store = new JsonMetadataStore(this.profileDirectory(profileId), {
        profileId,
        beforeFirstLoad: () => this.migrateLegacySnapshot(profileId),
      });
      this.cache.set(profileId, store);
    }

    return store;
  }

  metadataFilePath(profileId: string): string {
    return join(this.profileDirectory(profileId), "metadata.json");
  }

  private profileDirectory(profileId: string): string {
    return join(this.rootDirectory, "profiles", toSafeSegment(profileId));
  }

  private async migrateLegacySnapshot(profileId: string): Promise<void> {
    const legacyPath = join(this.rootDirectory, "metadata.json");
    const target = this.metadataFilePath(profileId);
    let raw: string;
    try {
      raw = await readFile(legacyPath, "utf8");
    } catch {
      return;
    }

    try {
      await readFile(target, "utf8");
      return;
    } catch {
      // profile snapshot does not exist yet; continue
    }

    let legacy: { profileId?: string; run?: { id?: string } };
    try {
      legacy = JSON.parse(raw);
    } catch {
      return;
    }

    const owner = legacy.profileId ?? parseRunProfileId(legacy.run?.id);
    if (owner !== profileId) {
      return;
    }

    await mkdir(this.profileDirectory(profileId), { recursive: true });
    // Re-check right before publishing so a fresh save can never be replaced by the legacy copy.
    try {
      await readFile(target, "utf8");
      return;
    } catch {
      // still absent
    }

    await writeJsonAtomically(target, JSON.stringify({ ...legacy, profileId }, null, 2));
  }
}

export function parseRunProfileId(runId: string | undefined): string | undefined {
  const match = /^index:(.+):\d+$/.exec(runId ?? "");
  return match?.[1];
}

function toSafeSegment(profileId: string): string {
  const encoded = encodeURIComponent(profileId).replace(/\./g, "%2E");
  return encoded.length > 0 ? encoded : "%00";
}
