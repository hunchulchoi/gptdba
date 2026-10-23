import type { SchemaMappingDto } from "../api/contracts";
import { validateSchemaMap } from "../domain/envCompare";
import { InvalidArgumentError } from "../errors";

export const MAX_COMPARISON_NAME = 200;
export const MAX_SCHEMA_MAPPINGS = 100;
export const MAX_SCHEMA_NAME = 1024;

/** A saved comparison between two connections (GPTWEB-27 §2). */
export interface EnvComparison {
  id: string;
  name: string;
  baseConnectionId: string;
  targetConnectionId: string;
  schemaMap: SchemaMappingDto[];
  options: { includeComments: boolean; includeColumnOrder: boolean };
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** Optimistic lock. Starts at 1; every update adds one. */
  version: number;
}

/** Validated, normalized definition of a comparison (what create and update store). */
export interface EnvComparisonInput {
  name: string;
  baseConnectionId: string;
  targetConnectionId: string;
  schemaMap: SchemaMappingDto[];
  options: { includeComments: boolean; includeColumnOrder: boolean };
}

/**
 * Trims the name (1..200 characters), fills defaults, and rejects a comparison of a connection with itself and a
 * schema map that is not 1:1 (InvalidArgumentError). Schema names are kept exactly as given.
 */
export function normalizeEnvComparisonInput(input: {
  name: string;
  baseConnectionId: string;
  targetConnectionId: string;
  schemaMap?: SchemaMappingDto[];
  options?: { includeComments?: boolean; includeColumnOrder?: boolean };
}): EnvComparisonInput {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || Array.from(name).length > MAX_COMPARISON_NAME) {
    throw new InvalidArgumentError(`name must be 1 to ${MAX_COMPARISON_NAME} characters`);
  }
  if (input.baseConnectionId === input.targetConnectionId) {
    throw new InvalidArgumentError("Base and target must be different connections");
  }
  const schemaMap = (input.schemaMap ?? []).map((entry) => ({ base: entry.base, target: entry.target }));
  if (schemaMap.length > MAX_SCHEMA_MAPPINGS) {
    throw new InvalidArgumentError(`At most ${MAX_SCHEMA_MAPPINGS} schema mappings are allowed`);
  }
  validateSchemaMap(schemaMap);
  if (schemaMap.some((entry) => entry.base.length > MAX_SCHEMA_NAME || entry.target.length > MAX_SCHEMA_NAME)) {
    throw new InvalidArgumentError("A schema name is too long");
  }
  const includeComments = input.options?.includeComments ?? false;
  if (typeof includeComments !== "boolean") {
    throw new InvalidArgumentError("includeComments must be a boolean");
  }
  const includeColumnOrder = input.options?.includeColumnOrder ?? false;
  if (typeof includeColumnOrder !== "boolean") {
    throw new InvalidArgumentError("includeColumnOrder must be a boolean");
  }
  return { name, baseConnectionId: input.baseConnectionId, targetConnectionId: input.targetConnectionId, schemaMap, options: { includeComments, includeColumnOrder } };
}

/**
 * Saved environment comparisons. The repository stores and version-locks; who may see or change one is the service's
 * business (it needs the connection permissions). Ids are server-generated uuids. Deleting a connection deletes its
 * comparisons (PostgreSQL: foreign key cascade); deleting the creator keeps them with `createdBy` null.
 */
export interface EnvComparisonRepository {
  create(input: Parameters<typeof normalizeEnvComparisonInput>[0], createdBy: string | null): Promise<EnvComparison>;
  get(id: string): Promise<EnvComparison | undefined>;
  /** Most recently updated first (then id). */
  list(): Promise<EnvComparison[]>;
  /** Replaces the definition under `expectedVersion`; a mismatch throws VersionConflictError. Unknown id: NotFoundError. */
  update(id: string, input: Parameters<typeof normalizeEnvComparisonInput>[0], expectedVersion: number): Promise<EnvComparison>;
  /** Unknown id: NotFoundError. */
  delete(id: string): Promise<void>;
}
