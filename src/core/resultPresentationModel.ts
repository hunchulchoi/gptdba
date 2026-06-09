import { ImpactCandidate, SearchResult, SqlDraft } from "../domain/types";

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

export function createSearchPresentationModel(results: SearchResult[]): SearchPresentationModel {
  return {
    title: "Search Results",
    lines: results.map((result) => `${result.label} (${result.entityType}): ${result.reason}`),
  };
}

export function createSqlDraftPresentationModel(draft: SqlDraft): SqlDraftPresentationModel {
  return {
    title: "SQL Draft",
    body: `${draft.sql}\n\n${draft.explanation}`,
    contextLines: draft.context.map((item) => `${item.label} (${item.entityType}): ${item.reason}`),
  };
}

export function createImpactPresentationModel(candidates: ImpactCandidate[]): ImpactPresentationModel {
  return {
    title: "Impact Analysis",
    lines: candidates.map((candidate) => `${candidate.tableName}: ${candidate.reasons.join(", ")}`),
  };
}
