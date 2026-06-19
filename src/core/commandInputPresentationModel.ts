import { DatabaseProfileSummary } from "../profiles/databaseProfiles";

export interface DatabaseProfileSelectionOption {
  profileId: string;
  label: string;
  description: string;
  detail: string;
  selected: boolean;
}

export interface DatabaseProfileSelectionPresentationModel {
  title: string;
  emptyStateMessage: string;
  options: DatabaseProfileSelectionOption[];
}

export interface SemanticRelationFieldModel {
  label: string;
  placeholder?: string;
  value: string;
}

export interface SemanticRelationPresentationModel {
  title: string;
  fields: {
    sourceTableId: SemanticRelationFieldModel;
    sourceColumnId: SemanticRelationFieldModel;
    targetTableId: SemanticRelationFieldModel;
    targetColumnId: SemanticRelationFieldModel;
    label: SemanticRelationFieldModel;
    note: SemanticRelationFieldModel;
  };
  actions: {
    submit: string;
    cancel: string;
  };
}

export function createDatabaseProfileSelectionPresentationModel(
  profiles: DatabaseProfileSummary[],
): DatabaseProfileSelectionPresentationModel {
  return {
    title: "Select the active database profile",
    emptyStateMessage: "No database profiles yet. Run GPTDBA: Add Database Profile first.",
    options: profiles.map((profile) => ({
      profileId: profile.id,
      label: profile.name,
      description: profile.active ? "Active" : `${profile.host}:${profile.port}/${profile.database}`,
      detail: formatDatabaseProfileConnection(profile),
      selected: profile.active,
    })),
  };
}

export function createSemanticRelationPresentationModel(
  sourceTableId: string,
): SemanticRelationPresentationModel {
  return {
    title: "Add Semantic Relation",
    fields: {
      sourceTableId: {
        label: "Source table id",
        value: sourceTableId,
      },
      sourceColumnId: {
        label: "Optional source column id",
        placeholder: "column:orders.customer_id",
        value: "",
      },
      targetTableId: {
        label: "Target table id",
        placeholder: "table:customers",
        value: "",
      },
      targetColumnId: {
        label: "Optional target column id",
        placeholder: "column:customers.id",
        value: "",
      },
      label: {
        label: "Label",
        placeholder: "business customer",
        value: "",
      },
      note: {
        label: "Optional note",
        placeholder: "Why this relation matters even without a real FK",
        value: "",
      },
    },
    actions: {
      submit: "Save Relation",
      cancel: "Cancel",
    },
  };
}

function formatDatabaseProfileConnection(
  profile: Pick<DatabaseProfileSummary, "username" | "host" | "port" | "database">,
): string {
  return `${profile.username}@${profile.host}:${profile.port}/${profile.database}`;
}
