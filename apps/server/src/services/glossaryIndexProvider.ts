import { GlossaryIndex, GlossaryRepository, buildGlossaryIndex } from "@gptdba/core";

/**
 * The glossary as a lookup index, rebuilt only when the glossary version moves (one cheap version read per call).
 * An empty glossary has `version` 0 and `index.empty`: naming checks are off and term expansion finds nothing.
 */
export class GlossaryIndexProvider {
  private cached: { key: number; version: number; index: GlossaryIndex } | undefined;
  private building: Promise<{ version: number; index: GlossaryIndex }> | undefined;

  constructor(private readonly glossary: Pick<GlossaryRepository, "version" | "snapshot">) {}

  async current(): Promise<{ version: number; index: GlossaryIndex }> {
    const stored = await this.glossary.version();
    if (this.cached && this.cached.key === stored) {
      return { version: this.cached.version, index: this.cached.index };
    }
    // Several callers that notice the same change share one rebuild.
    this.building ??= this.build().finally(() => {
      this.building = undefined;
    });
    return this.building;
  }

  private async build(): Promise<{ version: number; index: GlossaryIndex }> {
    const snapshot = await this.glossary.snapshot();
    const index = buildGlossaryIndex(snapshot);
    const built = { version: index.empty ? 0 : snapshot.glossaryVersion, index };
    // Keyed by what was read (it may be newer than the version asked for); an empty glossary reports "version 0" to callers.
    this.cached = { key: snapshot.glossaryVersion, ...built };
    return built;
  }
}
