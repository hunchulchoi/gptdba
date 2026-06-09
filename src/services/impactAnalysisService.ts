import { ImpactCandidate } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class ImpactAnalysisService {
  constructor(private readonly store: MetadataStore) {}

  async analyze(tableId: string, depth = 1): Promise<ImpactCandidate[]> {
    return this.store.getImpactCandidates(tableId, depth);
  }
}
