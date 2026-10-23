import type { GlossaryDomainDto, GlossaryImportResultDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto } from "../api/contracts";
import { GlossaryChange, GlossaryMutation, applyChange, applyGlossaryMutation, planGlossaryImport } from "../domain/glossaryModel";
import type { GlossaryRepository } from "../ports/glossaryRepository";

/** Reference implementation of GlossaryRepository (tests, local development). Every operation is atomic: it plans first, then swaps the state. */
export class InMemoryGlossaryRepository implements GlossaryRepository {
  private state: GlossaryResponse = { words: [], domains: [], terms: [], glossaryVersion: 0 };

  async snapshot(): Promise<GlossaryResponse> {
    return structuredClone(this.state);
  }

  async version(): Promise<number> {
    return this.state.glossaryVersion;
  }

  private run<T>(mutation: GlossaryMutation): T {
    const { change, result } = applyGlossaryMutation(this.state, mutation);
    this.commit(change);
    return structuredClone(result) as T;
  }

  private commit(change: GlossaryChange): void {
    this.state = applyChange(this.state, change);
  }

  async createWord(input: Parameters<GlossaryRepository["createWord"]>[0]): Promise<GlossaryWordDto> {
    return this.run({ kind: "word", op: "create", input });
  }
  async updateWord(id: string, input: Parameters<GlossaryRepository["updateWord"]>[1], expectedVersion: number): Promise<GlossaryWordDto> {
    return this.run({ kind: "word", op: "update", id, input, expectedVersion });
  }
  async deleteWord(id: string, expectedVersion?: number): Promise<void> {
    this.run({ kind: "word", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  async createDomain(input: Parameters<GlossaryRepository["createDomain"]>[0]): Promise<GlossaryDomainDto> {
    return this.run({ kind: "domain", op: "create", input });
  }
  async updateDomain(id: string, input: Parameters<GlossaryRepository["updateDomain"]>[1], expectedVersion: number): Promise<GlossaryDomainDto> {
    return this.run({ kind: "domain", op: "update", id, input, expectedVersion });
  }
  async deleteDomain(id: string, expectedVersion?: number): Promise<void> {
    this.run({ kind: "domain", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  async createTerm(input: Parameters<GlossaryRepository["createTerm"]>[0]): Promise<GlossaryTermDto> {
    return this.run({ kind: "term", op: "create", input });
  }
  async updateTerm(id: string, input: Parameters<GlossaryRepository["updateTerm"]>[1], expectedVersion: number): Promise<GlossaryTermDto> {
    return this.run({ kind: "term", op: "update", id, input, expectedVersion });
  }
  async deleteTerm(id: string, expectedVersion?: number): Promise<void> {
    this.run({ kind: "term", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  async import(data: Parameters<GlossaryRepository["import"]>[0], options: { mode: "merge" | "replace"; dryRun: boolean }): Promise<GlossaryImportResultDto> {
    const plan = planGlossaryImport(this.state, data, options.mode);
    if (!options.dryRun && plan.result.errors.length === 0) {
      this.commit(plan.change);
    }
    return { dryRun: options.dryRun, ...structuredClone(plan.result) };
  }
}
