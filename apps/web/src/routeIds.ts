import { useLocation } from "react-router";

const ROUTE = /^\/c\/([^/]+)(?:\/(?:s\/([^/]+)|o\/([^/]+)|d\/([^/]+)|(search)|(erd)|(d)|tags\/([^/]+)|(settings)|(changes)|(sensitive)|(naming)|(classification)))?\/?$/;

/** Decodes one raw path segment exactly once (ids may contain a literal "%2F" or "%25"). */
export function decodeSegment(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The connection, schema and object ids of a pathname, taken from the RAW segments.
 * React Router's own params decode `%252F` twice-ish (to "/"), so pages and the tree both use this instead.
 */
export function parseRouteIds(pathname: string): { cid?: string; schema?: string; oid?: string; did?: string; search?: boolean; erd?: boolean; diagrams?: boolean; tag?: string; settings?: boolean; changes?: boolean; sensitive?: boolean; naming?: boolean; classification?: boolean } {
  const m = ROUTE.exec(pathname);
  if (!m) {
    return {};
  }
  return { cid: decodeSegment(m[1]), schema: decodeSegment(m[2]), oid: decodeSegment(m[3]), did: decodeSegment(m[4]), ...(m[5] ? { search: true } : {}), ...(m[6] ? { erd: true } : {}), ...(m[7] ? { diagrams: true } : {}), ...(m[8] ? { tag: decodeSegment(m[8]) } : {}), ...(m[9] ? { settings: true } : {}), ...(m[10] ? { changes: true } : {}), ...(m[11] ? { sensitive: true } : {}), ...(m[12] ? { naming: true } : {}), ...(m[13] ? { classification: true } : {}) };
}

export function useRouteIds() {
  return parseRouteIds(useLocation().pathname);
}
