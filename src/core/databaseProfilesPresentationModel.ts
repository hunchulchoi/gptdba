import { DatabaseProfileSummary } from "../profiles/databaseProfiles";

export interface DatabaseProfilesPresentationItem {
  profileId: string;
  label: string;
  adapterId: string;
  description: string;
  tooltip: string;
  active: boolean;
  username: string;
  host: string;
  port: number;
  database: string;
  connectionText: string;
  lastIndexedAt?: string;
}

export interface DatabaseProfilesPresentationModel {
  isEmpty: boolean;
  items: DatabaseProfilesPresentationItem[];
}

export function createDatabaseProfilesPresentationModel(
  profiles: DatabaseProfileSummary[],
): DatabaseProfilesPresentationModel {
  return {
    isEmpty: profiles.length === 0,
    items: profiles.map((profile) => ({
      profileId: profile.id,
      label: profile.name,
      adapterId: profile.adapterId,
      active: profile.active,
      username: profile.username,
      host: profile.host,
      port: profile.port,
      database: profile.database,
      connectionText: formatDatabaseProfileConnection(profile),
      lastIndexedAt: profile.lastIndexedAt,
      description: buildDescription(profile),
      tooltip: buildTooltip(profile),
    })),
  };
}

export function formatDatabaseProfileConnection(
  profile: Pick<DatabaseProfileSummary, "username" | "host" | "port" | "database">,
): string {
  return `${profile.username}@${profile.host}:${profile.port}/${profile.database}`;
}

function buildDescription(profile: DatabaseProfileSummary): string {
  const descriptionParts = [profile.active ? "Active" : "Set active"];
  descriptionParts.push(profile.lastIndexedAt ? `Indexed ${formatIsoTimestamp(profile.lastIndexedAt)}` : "Never indexed");
  return descriptionParts.join(" · ");
}

function buildTooltip(profile: DatabaseProfileSummary): string {
  const connection = formatDatabaseProfileConnection(profile);
  return profile.active
    ? `${profile.name}\nActive database profile\n${connection}`
    : `${profile.name}\nClick to make this the active database profile\n${connection}`;
}

function formatIsoTimestamp(value: string): string {
  return value.replace("T", " ").replace(/\.\d{3}Z$/, "").replace("Z", "");
}
