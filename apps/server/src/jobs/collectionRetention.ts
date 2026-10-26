import type { MetadataRepository, SourceEvidenceRepository } from "@gptdba/core";
import { cleanupMissingClassifications } from "../classification/classificationCleanup";
import type { ClassificationStore } from "../classification/classificationStore";
import { cleanupMissingEvidence } from "../services/evidenceService";

/**
 * The runner's retention step: prune old collections, then delete source evidence (GPTWEB-32) and AI classifications
 * (GPTWEB-33) whose object is not in the latest collection. Every step always runs; a failure in one never stops the others. The first failure is rethrown
 * afterwards so the runner logs it (the runner already treats a failing retention as non-fatal for the collection).
 */
export function createCollectionRetention(deps: { prune?: (connectionId: string) => Promise<unknown>; metadata: MetadataRepository; evidence?: SourceEvidenceRepository; classifications?: Pick<ClassificationStore, "deleteMissing"> }): (connectionId: string) => Promise<void> {
  return async (connectionId) => {
    let failure: unknown;
    let failed = false;
    const attempt = async (step: () => Promise<unknown>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    };
    if (deps.prune) {
      await attempt(() => deps.prune!(connectionId));
    }
    if (deps.evidence) {
      await attempt(() => cleanupMissingEvidence({ metadata: deps.metadata, evidence: deps.evidence! }, connectionId));
    }
    if (deps.classifications) {
      await attempt(() => cleanupMissingClassifications({ metadata: deps.metadata, classifications: deps.classifications! }, connectionId));
    }
    if (failed) {
      throw failure;
    }
  };
}
