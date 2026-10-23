import type { DefinitionExportQuery } from "@gptdba/core";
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

export function createExporter(fetchImpl: FetchLike = (input, init) => fetch(input, init)): ExportFn {
  return async (cid, query) => {
    let response: Response;
    try {
      response = await fetchImpl(exportPath(cid, query), { method: "GET", credentials: "same-origin" });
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
    return { blob, filename: parseContentDisposition(response.headers.get("content-disposition")) ?? `definitions.${query.format}` };
  };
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
