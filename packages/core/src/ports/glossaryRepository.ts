import type { GlossaryDomainDto, GlossaryImportResultDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto } from "../api/contracts";
import type { GlossaryDomainInput, GlossaryImportData, GlossaryImportMode, GlossaryTermInput, GlossaryWordInput } from "../domain/glossaryModel";

/**
 * The team glossary (GPTWEB-28 §1): one dictionary of words, domains and terms for the whole installation. The
 * repository stores and enforces consistency (unique names/abbreviations, synonyms without clashes, a term's column
 * name equals its words' abbreviations joined by "_"); who may write is the service's business.
 *
 * Errors: NotFoundError (unknown id), VersionConflictError (`expectedVersion` is stale), ConflictError (a unique value is
 * taken), InUseError (deleting a word that terms use), InvalidArgumentError (a value or reference is invalid).
 * Every successful change raises `glossaryVersion` by exactly one; a failed one leaves everything as it was.
 */
export interface GlossaryRepository {
  /** Everything, each list ordered by name. */
  snapshot(): Promise<GlossaryResponse>;
  /** `glossaryVersion` alone (0 for a glossary that never changed). */
  version(): Promise<number>;

  createWord(input: GlossaryWordInput): Promise<GlossaryWordDto>;
  /** Changing the abbreviation rewrites the column name of the terms that use the word. */
  updateWord(id: string, input: GlossaryWordInput, expectedVersion: number): Promise<GlossaryWordDto>;
  /** `expectedVersion` is checked when given. */
  deleteWord(id: string, expectedVersion?: number): Promise<void>;

  createDomain(input: GlossaryDomainInput): Promise<GlossaryDomainDto>;
  updateDomain(id: string, input: GlossaryDomainInput, expectedVersion: number): Promise<GlossaryDomainDto>;
  /** Terms that used the domain keep existing without one. */
  deleteDomain(id: string, expectedVersion?: number): Promise<void>;

  /** Without `columnName` it is derived from the words' abbreviations. */
  createTerm(input: GlossaryTermInput): Promise<GlossaryTermDto>;
  updateTerm(id: string, input: GlossaryTermInput, expectedVersion: number): Promise<GlossaryTermDto>;
  deleteTerm(id: string, expectedVersion?: number): Promise<void>;

  /**
   * Plans the import against the current glossary and, unless `dryRun`, applies it in one transaction when there is no
   * error. Returns what was (or would be) added, updated and removed, and the row errors.
   */
  import(data: GlossaryImportData, options: { mode: GlossaryImportMode; dryRun: boolean }): Promise<GlossaryImportResultDto>;
}
