import { GptdbaError, PermissionDeniedError, getDiagnostic } from "@gptdba/core";
import { HttpApiError, STATUS_BY_CODE } from "../http/httpError";

/** One tool result never exceeds this many bytes of JSON (GPTWEB-26 §3). */
export const MAX_RESULT_BYTES = 256 * 1024;

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

interface Slot {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  size: number;
}

/** The largest array or long string inside `root` (not the root itself), by serialized size. */
function largestSlot(root: unknown): Slot | null {
  let best: Slot | null = null;
  const visit = (node: unknown, parent: Slot["parent"] | null, key: string | number): void => {
    if (parent !== null && (typeof node === "string" ? node.length > 64 : Array.isArray(node) && node.length > 1)) {
      const size = bytes(node);
      if (best === null || size > best.size) {
        best = { parent, key, size };
      }
    }
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, node, index));
    } else if (typeof node === "object" && node !== null) {
      for (const [childKey, child] of Object.entries(node)) {
        visit(child, node as Record<string, unknown>, childKey);
      }
    }
  };
  visit(root, null, "");
  return best;
}

/**
 * Keeps `data` within `max` bytes by halving its biggest list (or cutting its longest text) until it fits, and
 * flags the result `truncated: true`. Never invents data; what stays is a prefix of what was there.
 */
export function capResult(data: Record<string, unknown>, max = MAX_RESULT_BYTES): Record<string, unknown> {
  if (bytes(data) <= max) {
    return data;
  }
  // Cutting a page that has a cursor would make the cursor skip the dropped items. Such tools must re-page (fitPage).
  if (data.nextCursor !== undefined) {
    throw new Error("capResult: a result carrying a cursor must be re-paged with a smaller limit, not truncated");
  }
  const copy = structuredClone(data);
  copy.truncated = true;
  copy.truncatedNote = "Result was cut to fit the size limit. Narrow the request (fewer objects, a schema, a kind) to see the rest.";
  for (let round = 0; round < 200 && bytes(copy) > max; round += 1) {
    const slot = largestSlot(copy);
    if (!slot) {
      break;
    }
    const target = (slot.parent as Record<string | number, unknown>)[slot.key];
    if (Array.isArray(target)) {
      target.length = Math.floor(target.length / 2);
    } else if (typeof target === "string") {
      (slot.parent as Record<string | number, unknown>)[slot.key] = target.slice(0, Math.floor(target.length * 0.7));
    }
  }
  if (bytes(copy) > max) {
    return { truncated: true, truncatedNote: "Result is too large to return. Narrow the request." };
  }
  return copy;
}

/**
 * Fetches a page and, while it is over `max` bytes, asks again for a page half as big, so the page's `nextCursor`
 * always points right after the last item returned. Flags `truncated: true` when the size had to shrink.
 */
export async function fitPage<T extends object>(limit: number, fetchPage: (limit: number) => Promise<T>, max = MAX_RESULT_BYTES): Promise<T & { truncated?: true } & Record<string, unknown>> {
  let size = limit;
  let shrunk = false;
  for (;;) {
    const page = await fetchPage(size);
    if (size > 1 && bytes(page) > max) {
      size = Math.max(1, Math.floor(size / 2));
      shrunk = true;
      continue;
    }
    return (shrunk ? { ...page, truncated: true } : page) as T & { truncated?: true } & Record<string, unknown>;
  }
}

export function okResult(data: Record<string, unknown>): ToolResult {
  const capped = capResult(data);
  return { content: [{ type: "text", text: JSON.stringify(capped) }], structuredContent: capped };
}

export function errorResult(code: string, message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }] };
}

/**
 * Turns a failure into a tool error that is safe to show: only fixed domain messages (the same texts the HTTP API
 * answers with) pass. Anything unexpected becomes a generic message; its details go to the server log only.
 */
export function toolError(error: unknown, log: { error(fields: object, message: string): void; warn(fields: object, message: string): void }): ToolResult {
  if (error instanceof HttpApiError) {
    log.warn({ code: error.apiCode, diagnostic: getDiagnostic(error.source) }, "mcp tool: source database call failed");
    return errorResult(error.apiCode, error.message);
  }
  if (error instanceof PermissionDeniedError) {
    return errorResult(error.code, error.message);
  }
  if (error instanceof GptdbaError && STATUS_BY_CODE[error.code] !== undefined && STATUS_BY_CODE[error.code] < 500) {
    return errorResult(error.code, error.message);
  }
  log.error({ errorName: (error as Error)?.name, code: (error as { code?: unknown })?.code, diagnostic: getDiagnostic(error) }, "mcp tool failed");
  return errorResult("INTERNAL_ERROR", "Internal server error");
}
