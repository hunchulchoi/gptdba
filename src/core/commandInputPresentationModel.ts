import { DatabaseProfileSummary } from "../profiles/databaseProfiles";
import { defaultLocalizer, Localizer } from "./i18n";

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
  actions: { submit: string; cancel: string };
}

export function createDatabaseProfileSelectionPresentationModel(
  profiles: DatabaseProfileSummary[],
  localizer: Localizer = defaultLocalizer,
): DatabaseProfileSelectionPresentationModel {
  return {
    title: localizer.t("profiles.select.title"),
    emptyStateMessage: localizer.t("profiles.select.empty"),
    options: profiles.map((profile) => ({
      profileId: profile.id,
      label: profile.name,
      description: profile.active
        ? localizer.t("profiles.select.active")
        : `${profile.host}:${profile.port}/${profile.database}`,
      detail: formatDatabaseProfileConnection(profile),
      selected: profile.active,
    })),
  };
}

export function createSemanticRelationPresentationModel(
  sourceTableId: string,
  localizer: Localizer = defaultLocalizer,
): SemanticRelationPresentationModel {
  return {
    title: localizer.t("semanticRelation.title"),
    fields: {
      sourceTableId: {
        label: localizer.t("semanticRelation.sourceTableId.label"),
        value: sourceTableId,
      },
      sourceColumnId: {
        label: localizer.t("semanticRelation.sourceColumnId.label"),
        placeholder: "column:orders.customer_id",
        value: "",
      },
      targetTableId: {
        label: localizer.t("semanticRelation.targetTableId.label"),
        placeholder: "table:customers",
        value: "",
      },
      targetColumnId: {
        label: localizer.t("semanticRelation.targetColumnId.label"),
        placeholder: "column:customers.id",
        value: "",
      },
      label: {
        label: localizer.t("semanticRelation.label.label"),
        placeholder: localizer.t("semanticRelation.label.placeholder"),
        value: "",
      },
      note: {
        label: localizer.t("semanticRelation.note.label"),
        placeholder: localizer.t("semanticRelation.note.placeholder"),
        value: "",
      },
    },
    actions: {
      submit: localizer.t("semanticRelation.actions.submit"),
      cancel: localizer.t("semanticRelation.actions.cancel"),
    },
  };
}

export function formatDatabaseProfileConnection(profile: Pick<DatabaseProfileSummary, "database" | "host" | "port" | "username">): string {
  return `${profile.username}@${profile.host}:${profile.port}/${profile.database}`;
}
