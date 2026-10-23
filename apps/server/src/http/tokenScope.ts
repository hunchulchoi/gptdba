import type { PermissionNeed } from "@gptdba/core";

const API = "/api/v1";

/**
 * What a personal API token may call over the REST API (GPTWEB-26 §2). Derived from route registration data
 * (method, URL template, `config.access`), never from a list of paths a new route could be missing from:
 * a route is reachable by a token only if it is a GET/HEAD and either
 *  - a connection route whose declared right is exactly "read" (so preview/edit/collect/admin stay closed), or
 *  - one of the two connection-less read routes below.
 * Everything else, including routes added later and unknown paths, is denied.
 */
export function bearerMayCall(method: string, routeUrl: string | undefined, access: PermissionNeed | undefined): boolean {
  if ((method !== "GET" && method !== "HEAD") || routeUrl === undefined) {
    return false;
  }
  if (routeUrl === `${API}/connections` || routeUrl === `${API}/auth/me`) {
    return true;
  }
  return routeUrl.startsWith(`${API}/connections/:cid`) && access === "read";
}

/** The raw token of an `Authorization: Bearer …` header: undefined = no Bearer credential, "" = Bearer without a token. */
export function bearerFrom(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /^Bearer(?:\s+(.*))?$/i.exec(value.trim());
  return match ? (match[1] ?? "").trim() : undefined;
}
