import { DatabaseProfileSummary } from "../profiles/databaseProfiles";
import { IngestionRun } from "../store/metadataStore";
import { defaultLocalizer, Localizer } from "./i18n";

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
  localizer: Localizer = defaultLocalizer,
): DatabaseStatusPresentationModel {
  if (!snapshot.activeProfile) {
    return {
      text: localizer.t("status.noActiveDatabase.text"),
      tooltip: localizer.t("status.noActiveDatabase.tooltip"),
    };
  }

  const indexedAt = snapshot.activeProfile.lastIndexedAt ?? snapshot.latestRun?.completedAt;
  const indexedText = indexedAt
    ? localizer.t("status.indexedAt", { time: formatIsoTimestamp(indexedAt) })
    : localizer.t("status.notIndexedYet");

  return {
    text: localizer.t("status.activeDatabase.text", {
      name: snapshot.activeProfile.name,
      indexedText,
    }),
    tooltip: localizer.t("status.activeDatabase.tooltip", { name: snapshot.activeProfile.name }),
  };
}

function formatIsoTimestamp(value: string): string {
  return value.replace("T", " ").replace(/\.\d{3}Z$/, "").replace("Z", "");
}
