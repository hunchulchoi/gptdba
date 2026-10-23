import { randomUUID } from "node:crypto";
import { NotFoundError, VersionConflictError } from "../errors";
import { EnvComparison, EnvComparisonRepository, normalizeEnvComparisonInput } from "../ports/envComparisonRepository";

/** Reference implementation of EnvComparisonRepository (tests, local development). */
export class InMemoryEnvComparisonRepository implements EnvComparisonRepository {
  private readonly items = new Map<string, EnvComparison>();
  private clock = 0;

  async create(input: Parameters<EnvComparisonRepository["create"]>[0], createdBy: string | null): Promise<EnvComparison> {
    const definition = normalizeEnvComparisonInput(input);
    const at = this.tick();
    const item: EnvComparison = { ...definition, id: randomUUID(), createdBy, createdAt: at, updatedAt: at, version: 1 };
    this.items.set(item.id, item);
    return structuredClone(item);
  }

  async get(id: string): Promise<EnvComparison | undefined> {
    const item = this.items.get(id);
    return item && structuredClone(item);
  }

  async list(): Promise<EnvComparison[]> {
    return [...this.items.values()]
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1))
      .map((item) => structuredClone(item));
  }

  async update(id: string, input: Parameters<EnvComparisonRepository["update"]>[1], expectedVersion: number): Promise<EnvComparison> {
    const current = this.items.get(id);
    if (!current) {
      throw new NotFoundError("Comparison", id);
    }
    const definition = normalizeEnvComparisonInput(input);
    if (current.version !== expectedVersion) {
      throw new VersionConflictError(`comparison ${id}`, expectedVersion, current.version);
    }
    const next: EnvComparison = { ...current, ...definition, version: current.version + 1, updatedAt: this.tick() };
    this.items.set(id, next);
    return structuredClone(next);
  }

  async delete(id: string): Promise<void> {
    if (!this.items.delete(id)) {
      throw new NotFoundError("Comparison", id);
    }
  }

  /** Strictly increasing ISO timestamps so ordering by updatedAt is deterministic within a millisecond. */
  private tick(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }
}
