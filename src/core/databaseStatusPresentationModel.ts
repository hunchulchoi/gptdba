import { IngestionRun } from "../store/metadataStore";
import { DatabaseProfileSummary } from "../profiles/databaseProfiles";

export interface DatabaseStatusSnapshot {
  activeProfile?: DatabaseProfileSummary;
  latestRun?: IngestionRun;
}

export interface DatabaseStatusPresentationModel {
  text: string;
  tooltip: string;
}

export function createDatabaseStatusPresentationModel(
  snapshot: DatabaseStatusSnapshot,
): DatabaseStatusPresentationModel {
  if (!snapshot.activeProfile) {
    return {
      text: "GPTDBA: No active database",
      tooltip: "No active database profile selected",
    };
  }

  const indexedAt = snapshot.activeProfile.lastIndexedAt ?? snapshot.latestRun?.completedAt;
  const indexedText = indexedAt ? `Indexed ${formatIsoTimestamp(indexedAt)}` : "Not indexed yet";
  return {
    text: `GPTDBA: ${snapshot.activeProfile.name} · ${indexedText}`,
    tooltip: `Active database profile: ${snapshot.activeProfile.name}`,
  };
}

function formatIsoTimestamp(value: string): string {
  return value.replace("T", " ").replace(/\.\d{3}Z$/, "").replace("Z", "");
}
