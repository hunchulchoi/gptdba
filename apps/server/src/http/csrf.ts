type Headers = Record<string, string | string[] | undefined>;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * CSRF defence for cookie sessions. State-changing requests must carry an `Origin` that is on the allow-list, and
 * browser fetch metadata, when present, must say `same-origin`. A request without an Origin is refused: browsers
 * always send one on cross-site POST/PUT/PATCH/DELETE, so only non-browser clients lack it, and those use no cookie.
 */
export function isSameOriginRequest(method: string, headers: Headers, allowedOrigins: readonly string[]): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) {
    return true;
  }
  const fetchSite = first(headers["sec-fetch-site"]);
  if (fetchSite !== undefined && fetchSite !== "same-origin") {
    return false;
  }
  const origin = first(headers.origin);
  return origin !== undefined && allowedOrigins.includes(origin);
}
