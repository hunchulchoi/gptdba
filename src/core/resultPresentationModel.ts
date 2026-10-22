import { ImpactCandidate, SearchResult, SqlDraft } from "../domain/types";
import { defaultLocalizer, Localizer } from "./i18n";

export interface SearchPresentationModel {
  title: string;
  lines: string[];
}

export interface SqlDraftPresentationModel {
  title: string;
  body: string;
  contextLines: string[];
}

export interface ImpactPresentationModel {
  title: string;
  lines: string[];
}

export function createSearchPresentationModel(
  results: SearchResult[],
  localizer: Localizer = defaultLocalizer,
): SearchPresentationModel {
  return {
    title: localizer.t("results.search.title"),
    lines: results.map((result) => `${result.label} (${result.entityType}): ${result.reason}`),
  };
}

export function createSqlDraftPresentationModel(
  draft: SqlDraft,
  localizer: Localizer = defaultLocalizer,
): SqlDraftPresentationModel {
  return {
    title: localizer.t("results.sqlDraft.title"),
    body: `${draft.sql}\n\n${draft.explanation}`,
    contextLines: draft.context.map((item) => `${item.label} (${item.entityType}): ${item.reason}`),
  };
}

export function createImpactPresentationModel(
  candidates: ImpactCandidate[],
  localizer: Localizer = defaultLocalizer,
): ImpactPresentationModel {
  return {
    title: localizer.t("results.impact.title"),
    lines: candidates.map((candidate) => `${candidate.tableName}: ${candidate.reasons.join(", ")}`),
  };
}
