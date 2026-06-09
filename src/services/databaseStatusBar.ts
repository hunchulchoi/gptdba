import { DatabaseStatusSnapshot, createDatabaseStatusPresentationModel } from "../core/databaseStatusPresentationModel";

export function formatDatabaseStatusLabel(snapshot: DatabaseStatusSnapshot): string {
  return createDatabaseStatusPresentationModel(snapshot).text;
}
