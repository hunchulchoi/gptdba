import {
  AuthUser,
  ForbiddenError,
  GlossaryDomainDto,
  GlossaryDomainWriteDto,
  GlossaryImportMode,
  GlossaryImportResultDto,
  GlossaryRepository,
  GlossaryResponse,
  GlossaryTermDto,
  GlossaryTermWriteDto,
  GlossaryWordDto,
  GlossaryWordWriteDto,
  InUseError,
  InvalidArgumentError,
  VersionConflictError,
} from "@gptdba/core";
import { HttpApiError, VersionConflictApiError } from "../http/httpError";
import { BusyError, Semaphore } from "../http/semaphore";
import { contentDisposition } from "./definitionExportService";
import { GlossaryCsvKind, GlossaryFileError, parseGlossaryCsv, parseGlossaryXlsx, renderGlossaryCsv, renderGlossaryXlsx, renderTemplateXlsx } from "./glossaryFiles";

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface GlossaryServiceDeps {
  glossary: GlossaryRepository;
  now?: () => Date;
  /** Imports and exports are CPU heavy: how many run at once (default 1) and how long one waits for a slot (default 2 s). */
  maxConcurrent?: number;
  waitMs?: number;
}

export interface GlossaryFile {
  body: Buffer | string;
  contentType: string;
  contentDisposition: string;
}

type Kind = "word" | "domain" | "term";

/**
 * The team glossary (GPTWEB-28). Everyone signed in reads; only system admins write. Rules that belong to the data
 * (unique names, consistent column names) are the repository's; this turns its typed errors into the HTTP model:
 * 400 for an invalid value, 409 CONFLICT for a taken name, 409 IN_USE, 409 VERSION_CONFLICT with the stored value.
 */
export class GlossaryService {
  private readonly gate: Semaphore;

  constructor(private readonly deps: GlossaryServiceDeps) {
    this.gate = new Semaphore(deps.maxConcurrent ?? 1);
  }

  async get(_actor: AuthUser): Promise<GlossaryResponse> {
    return this.deps.glossary.snapshot();
  }

  // ── CRUD ──────────────────────────────────────────────────────────────────────────────────────────────────
  createWord(actor: AuthUser, body: GlossaryWordWriteDto): Promise<GlossaryWordDto> {
    return this.write(actor, "word", () => this.deps.glossary.createWord(stripVersion(body)));
  }
  updateWord(actor: AuthUser, id: string, body: GlossaryWordWriteDto & { expectedVersion: number }): Promise<GlossaryWordDto> {
    return this.write(actor, "word", () => this.deps.glossary.updateWord(id, stripVersion(body), body.expectedVersion), id);
  }
  deleteWord(actor: AuthUser, id: string, expectedVersion?: number): Promise<void> {
    return this.write(actor, "word", () => this.deps.glossary.deleteWord(id, expectedVersion), id);
  }

  createDomain(actor: AuthUser, body: GlossaryDomainWriteDto): Promise<GlossaryDomainDto> {
    return this.write(actor, "domain", () => this.deps.glossary.createDomain(stripVersion(body)));
  }
  updateDomain(actor: AuthUser, id: string, body: GlossaryDomainWriteDto & { expectedVersion: number }): Promise<GlossaryDomainDto> {
    return this.write(actor, "domain", () => this.deps.glossary.updateDomain(id, stripVersion(body), body.expectedVersion), id);
  }
  deleteDomain(actor: AuthUser, id: string, expectedVersion?: number): Promise<void> {
    return this.write(actor, "domain", () => this.deps.glossary.deleteDomain(id, expectedVersion), id);
  }

  createTerm(actor: AuthUser, body: GlossaryTermWriteDto): Promise<GlossaryTermDto> {
    return this.write(actor, "term", () => this.deps.glossary.createTerm(stripVersion(body)));
  }
  updateTerm(actor: AuthUser, id: string, body: GlossaryTermWriteDto & { expectedVersion: number }): Promise<GlossaryTermDto> {
    return this.write(actor, "term", () => this.deps.glossary.updateTerm(id, stripVersion(body), body.expectedVersion), id);
  }
  deleteTerm(actor: AuthUser, id: string, expectedVersion?: number): Promise<void> {
    return this.write(actor, "term", () => this.deps.glossary.deleteTerm(id, expectedVersion), id);
  }

  private async write<T>(actor: AuthUser, kind: Kind, run: () => Promise<T>, id?: string): Promise<T> {
    this.assertAdmin(actor);
    try {
      return await run();
    } catch (error) {
      throw await this.translate(error, kind, id);
    }
  }

  assertAdmin(actor: AuthUser): void {
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
  }

  private async translate(error: unknown, kind: Kind, id: string | undefined): Promise<unknown> {
    if (error instanceof VersionConflictError) {
      const snapshot = await this.deps.glossary.snapshot();
      const list = (kind === "word" ? snapshot.words : kind === "domain" ? snapshot.domains : snapshot.terms) as { id: string }[];
      return new VersionConflictApiError(list.find((item) => item.id === id) ?? null);
    }
    if (error instanceof InvalidArgumentError) {
      return new HttpApiError(400, "INVALID_ARGUMENT", error.message);
    }
    if (error instanceof InUseError) {
      const names = error.usedBy.slice(0, 5).join(", ");
      return new HttpApiError(409, "IN_USE", `용어 ${names}${error.usedBy.length > 5 ? " 등" : ""}에서 쓰고 있어 지울 수 없습니다`);
    }
    return error;
  }

  // ── import ────────────────────────────────────────────────────────────────────────────────────────────────
  /** `file` is CSV (then `kind` says which list) or xlsx (sheets 단어, 도메인, 용어); the type is decided by the name and the bytes. */
  async import(actor: AuthUser, file: { filename: string; data: Buffer }, options: { mode: GlossaryImportMode; dryRun: boolean; kind?: GlossaryCsvKind }): Promise<GlossaryImportResultDto> {
    this.assertAdmin(actor);
    const lower = file.filename.toLowerCase();
    const xlsx = lower.endsWith(".xlsx");
    if (!xlsx && !lower.endsWith(".csv")) {
      throw new HttpApiError(400, "BAD_FILE", "Upload a .csv or .xlsx file");
    }
    if (!xlsx && options.kind === undefined) {
      throw new HttpApiError(400, "BAD_FILE", "A CSV file holds one kind: pass kind=words, domains or terms");
    }
    if (file.data.length > MAX_IMPORT_BYTES) {
      throw new HttpApiError(413, "FILE_TOO_LARGE", "The file is larger than 5 MB");
    }
    try {
      return await this.gate.run(async () => {
        let data;
        try {
          data = xlsx ? await parseGlossaryXlsx(file.data) : parseGlossaryCsv(file.data, options.kind as GlossaryCsvKind);
        } catch (error) {
          if (error instanceof GlossaryFileError) {
            throw new HttpApiError(400, "BAD_FILE", error.message);
          }
          throw error;
        }
        return this.deps.glossary.import(data, { mode: options.mode, dryRun: options.dryRun });
      }, this.deps.waitMs ?? 2000);
    } catch (error) {
      if (error instanceof BusyError) {
        throw new HttpApiError(503, "BUSY", "Another import or export is running; try again shortly");
      }
      throw error;
    }
  }

  // ── files ─────────────────────────────────────────────────────────────────────────────────────────────────
  async template(): Promise<GlossaryFile> {
    return { body: await renderTemplateXlsx(), contentType: XLSX_TYPE, contentDisposition: contentDisposition("xlsx", "용어사전-템플릿") };
  }

  async export(_actor: AuthUser, query: { format: "xlsx" | "csv"; kind?: GlossaryCsvKind }): Promise<GlossaryFile> {
    const date = (this.deps.now?.() ?? new Date()).toISOString().slice(0, 10).replace(/-/g, "");
    try {
      return await this.gate.run(async () => {
        const glossary = await this.deps.glossary.snapshot();
        if (query.format === "xlsx") {
          return { body: await renderGlossaryXlsx(glossary), contentType: XLSX_TYPE, contentDisposition: contentDisposition("xlsx", `용어사전-${date}`) };
        }
        const kind = query.kind ?? "terms";
        const label = kind === "words" ? "단어" : kind === "domains" ? "도메인" : "용어";
        return { body: renderGlossaryCsv(glossary, kind), contentType: "text/csv; charset=utf-8", contentDisposition: contentDisposition("csv", `용어사전-${label}-${date}`) };
      }, this.deps.waitMs ?? 2000);
    } catch (error) {
      if (error instanceof BusyError) {
        throw new HttpApiError(503, "BUSY", "Another import or export is running; try again shortly");
      }
      throw error;
    }
  }
}

/** The repository takes the definition without the lock field. */
function stripVersion<T extends { expectedVersion?: number }>(body: T): Omit<T, "expectedVersion"> {
  const { expectedVersion: _expected, ...rest } = body;
  void _expected;
  return rest;
}
