import type { DefinitionExportQuery } from "@gptdba/core";
import { paths, type AuditFilters } from "./endpoints";
import { ApiRequestError, type FetchLike } from "./http";

export interface ExportedFile {
  blob: Blob;
  filename: string;
}

export type ExportFn = (cid: string, query: DefinitionExportQuery) => Promise<ExportedFile>;
export type SaveBlobFn = (blob: Blob, filename: string) => void;

/** Filename from a Content-Disposition header: `filename*` (RFC 5987) first, then `filename=`. */
export function parseContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    const m = /^\s*[^']*'[^']*'(.*)$/.exec(star[1].trim());
    if (m) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        // fall through to filename=
      }
    }
  }
  const plain = /(?:^|[;\s])filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  const value = plain ? (plain[1] ?? plain[2]).trim() : "";
  return value === "" ? undefined : value;
}

const enc = encodeURIComponent;

export function exportPath(cid: string, q: DefinitionExportQuery): string {
  const parts: string[] = [`format=${enc(q.format)}`];
  for (const key of ["schema", "objects", "kind", "collection"] as const) {
    const v = q[key];
    if (v !== undefined && v !== "") parts.push(`${key}=${enc(v)}`);
  }
  return `/api/v1/connections/${enc(cid)}/export?${parts.join("&")}`;
}

async function download(fetchImpl: FetchLike, path: string, fallbackName: string): Promise<ExportedFile> {
  let response: Response;
  try {
    response = await fetchImpl(path, { method: "GET", credentials: "same-origin" });
  } catch {
    throw new ApiRequestError(0, "NETWORK", "Network error");
  }
  if (!response.ok) {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      parsed = undefined;
    }
    const v = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { code?: unknown; message?: unknown };
    throw new ApiRequestError(response.status, typeof v.code === "string" ? v.code : `HTTP_${response.status}`, typeof v.message === "string" ? v.message : `HTTP ${response.status}`, parsed);
  }
  const blob = await response.blob();
  return { blob, filename: parseContentDisposition(response.headers.get("content-disposition")) ?? fallbackName };
}

export function createExporter(fetchImpl: FetchLike = (input, init) => fetch(input, init)): ExportFn {
  return (cid, query) => download(fetchImpl, exportPath(cid, query), `definitions.${query.format}`);
}

/** GPTWEB-27: the same query keys the result page uses (`base`/`target` collections, `kind`, `change`). */
export interface ComparisonExportQuery {
  format: "xlsx" | "md";
  base?: string;
  target?: string;
  kind?: string;
  change?: string;
}

export type ComparisonExportFn = (comparisonId: string, query: ComparisonExportQuery) => Promise<ExportedFile>;

export function comparisonExportPath(id: string, q: ComparisonExportQuery): string {
  const parts: string[] = [`format=${enc(q.format)}`];
  for (const key of ["base", "target", "kind", "change"] as const) {
    const v = q[key];
    if (v !== undefined && v !== "") parts.push(`${key}=${enc(v)}`);
  }
  return `/api/v1/comparisons/${enc(id)}/export?${parts.join("&")}`;
}

export function createComparisonExporter(fetchImpl: FetchLike = (input, init) => fetch(input, init)): ComparisonExportFn {
  return (id, query) => download(fetchImpl, comparisonExportPath(id, query), `comparison.${query.format}`);
}

export type AuditExportFn = (filters: AuditFilters) => Promise<ExportedFile>;

export function createAuditExporter(fetchImpl: FetchLike = (input, init) => fetch(input, init)): AuditExportFn {
  return (filters) => download(fetchImpl, paths.auditExport(filters), "audit-log.csv");
}

export type GlossaryDownload = "template" | "xlsx" | "csv";
export type GlossaryExportFn = (what: GlossaryDownload) => Promise<ExportedFile>;

/** GPTWEB-28: the import template and the current glossary as xlsx/csv. */
export function createGlossaryExporter(fetchImpl: FetchLike = (input, init) => fetch(input, init)): GlossaryExportFn {
  return (what) => download(fetchImpl, what === "template" ? paths.glossaryTemplate() : paths.glossaryExport(what), what === "template" ? "glossary-template.xlsx" : `glossary.${what}`);
}

/** Browser download of an in-memory file. */
export const saveBlob: SaveBlobFn = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
};
