import { randomUUID } from "node:crypto";
import {
  DatabaseProfileThemeOverride,
  formatSupportedDatabaseProfileFormAdapters,
  isSupportedDatabaseProfileFormAdapterId,
  SupportedDatabaseProfileFormAdapterId,
} from "../core/databaseProfileTheme";
import { ConnectionProfile } from "../domain/types";

export interface DatabaseProfile extends ConnectionProfile {
  passwordSecretKey: string;
  createdAt: string;
  updatedAt: string;
  theme?: DatabaseProfileThemeOverride;
  lastIndexedAt?: string;
  indexExclusions?: IndexExclusionRules;
}

export interface IndexExclusionRules {
  tableIds: string[];
  patterns: string[];
}

export interface DatabaseProfileSummary {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  database: string;
  username: string;
  theme?: DatabaseProfileThemeOverride;
  active: boolean;
  lastIndexedAt?: string;
  indexExclusions: IndexExclusionRules;
}

export interface DatabaseProfileInput {
  name: string;
  adapterId: SupportedDatabaseProfileFormAdapterId;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  theme?: DatabaseProfileThemeOverride;
}

export interface KeyValueStore {
  get<T>(key: string): PromiseLike<T | undefined> | Promise<T | undefined> | T | undefined;
  update<T>(key: string, value: T): PromiseLike<void> | Promise<void> | void;
}

export interface SecretStore {
  store(key: string, value: string): PromiseLike<void> | Promise<void> | void;
  get(key: string): PromiseLike<string | undefined> | Promise<string | undefined> | string | undefined;
  delete(key: string): PromiseLike<void> | Promise<void> | void;
}

interface StoredDatabaseProfileState {
  profiles: DatabaseProfile[];
  activeProfileId?: string;
}

export class DatabaseProfileManager {
  private readonly profilesKey: string;
  private readonly activeProfileKey: string;

  constructor(
    private readonly state: KeyValueStore,
    private readonly secrets: SecretStore,
    keyPrefix = "gptdba.databaseProfiles",
  ) {
    this.profilesKey = `${keyPrefix}.profiles`;
    this.activeProfileKey = `${keyPrefix}.activeProfileId`;
  }

  async listProfiles(): Promise<DatabaseProfileSummary[]> {
    const state = await this.loadState();
    return state.profiles.map((profile) => this.toSummary(profile, state.activeProfileId));
  }

  async getActiveProfile(): Promise<DatabaseProfileSummary | undefined> {
    const state = await this.loadState();
    const profile = state.profiles.find((candidate) => candidate.id === state.activeProfileId);
    return profile ? this.toSummary(profile, state.activeProfileId) : undefined;
  }

  async addProfile(input: DatabaseProfileInput): Promise<DatabaseProfileSummary> {
    const validatedInput = validateDatabaseProfileInput(input);
    const state = await this.loadState();
    const duplicateName = state.profiles.find(
      (profile) => profile.name.trim().toLowerCase() === validatedInput.name.trim().toLowerCase(),
    );
    if (duplicateName) {
      throw new Error(`A database profile named "${validatedInput.name}" already exists.`);
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    const passwordSecretKey = `${this.profilesKey}.password.${id}`;
    const profile: DatabaseProfile = {
      id,
      name: validatedInput.name,
      adapterId: validatedInput.adapterId,
      host: validatedInput.host,
      port: validatedInput.port,
      database: validatedInput.database,
      username: validatedInput.username,
      theme: validatedInput.theme,
      passwordSecretKey,
      createdAt: now,
      updatedAt: now,
    };

    state.profiles.push(profile);
    if (!state.activeProfileId) {
      state.activeProfileId = profile.id;
    }

    await this.secrets.store(passwordSecretKey, validatedInput.password);
    await this.saveState(state);

    return this.toSummary(profile, state.activeProfileId);
  }

  async setActiveProfile(profileId: string): Promise<DatabaseProfileSummary | undefined> {
    const state = await this.loadState();
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      return undefined;
    }

    state.activeProfileId = profileId;
    profile.updatedAt = new Date().toISOString();
    await this.saveState(state);
    return this.toSummary(profile, state.activeProfileId);
  }

  async markProfileIndexed(profileId: string, indexedAt: string): Promise<DatabaseProfileSummary | undefined> {
    const state = await this.loadState();
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      return undefined;
    }

    profile.lastIndexedAt = indexedAt;
    profile.updatedAt = indexedAt;
    await this.saveState(state);
    return this.toSummary(profile, state.activeProfileId);
  }

  async setIndexExclusions(profileId: string, rules: IndexExclusionRules): Promise<DatabaseProfileSummary | undefined> {
    const state = await this.loadState();
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      return undefined;
    }

    const normalizedRules = normalizeIndexExclusions(rules);
    profile.indexExclusions = normalizedRules;
    profile.updatedAt = new Date().toISOString();
    await this.saveState(state);
    return this.toSummary(profile, state.activeProfileId);
  }

  async describeActiveProfile(): Promise<string> {
    const active = await this.getActiveProfile();
    if (!active) {
      return "No active database profile selected.";
    }

    return `${active.name} (${active.adapterId}) - ${active.username}@${active.host}:${active.port}/${active.database}`;
  }

  async getPassword(profileId: string): Promise<string | undefined> {
    const state = await this.loadState();
    const profile = state.profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      return undefined;
    }

    const password = await this.secrets.get(profile.passwordSecretKey);
    return typeof password === "string" ? password : undefined;
  }

  async getActivePassword(): Promise<string | undefined> {
    const active = await this.getActiveProfile();
    if (!active) {
      return undefined;
    }

    return this.getPassword(active.id);
  }

  private async loadState(): Promise<StoredDatabaseProfileState> {
    const state = await this.state.get<StoredDatabaseProfileState>(this.profilesKey);
    const activeProfileId = await this.state.get<string | undefined>(this.activeProfileKey);
    return {
      profiles: state?.profiles ?? [],
      activeProfileId: activeProfileId ?? state?.activeProfileId,
    };
  }

  private async saveState(state: StoredDatabaseProfileState): Promise<void> {
    await this.state.update(this.profilesKey, state);
    await this.state.update(this.activeProfileKey, state.activeProfileId);
  }

  private toSummary(profile: DatabaseProfile, activeProfileId?: string): DatabaseProfileSummary {
    return {
      id: profile.id,
      name: profile.name,
      adapterId: profile.adapterId,
      host: profile.host,
      port: profile.port,
      database: profile.database,
      username: profile.username,
      theme: profile.theme,
      active: profile.id === activeProfileId,
      lastIndexedAt: profile.lastIndexedAt,
      indexExclusions: normalizeIndexExclusions(profile.indexExclusions ?? emptyIndexExclusions()),
    };
  }
}

function normalizeIndexExclusions(rules: IndexExclusionRules): IndexExclusionRules {
  const patterns = [...new Set(rules.patterns.map((pattern) => pattern.trim()).filter(Boolean))];
  for (const pattern of patterns) {
    try {
      new RegExp(pattern);
    } catch {
      throw new Error(`Invalid table exclusion regular expression: ${pattern}`);
    }
  }

  return {
    tableIds: [...new Set(rules.tableIds.map((tableId) => tableId.trim()).filter(Boolean))],
    patterns,
  };
}

function emptyIndexExclusions(): IndexExclusionRules {
  return {
    tableIds: [],
    patterns: [],
  };
}

function validateDatabaseProfileInput(input: DatabaseProfileInput): DatabaseProfileInput {
  const name = requireTrimmedField(input.name, "Name");
  const adapterId = String(input.adapterId).trim();
  if (!isSupportedDatabaseProfileFormAdapterId(adapterId)) {
    throw new Error(
      `Unsupported adapter: ${adapterId || "unknown"}. Supported adapters: ${formatSupportedDatabaseProfileFormAdapters()}.`,
    );
  }

  const host = requireTrimmedField(input.host, "Host");
  const database = requireTrimmedField(input.database, "Database");
  const username = requireTrimmedField(input.username, "Username");
  const port = validatePort(input.port);

  return {
    ...input,
    name,
    adapterId,
    host,
    port,
    database,
    username,
  };
}

function requireTrimmedField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function validatePort(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("Port must be a positive number.");
  }
  if (value > 65535) {
    throw new Error("Port must be between 1 and 65535.");
  }

  return value;
}
