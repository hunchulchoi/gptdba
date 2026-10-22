import { readFileSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Vite emits `assets/<name>-<8+ char hash>.<ext>`: the name changes with the content, so it can be cached forever. */
const HASHED_ASSET = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // React Flow positions nodes with inline style attributes.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export interface StaticAsset {
  body: Buffer;
  contentType: string;
  cacheControl: string;
}

export interface StaticWeb {
  /** The file or SPA fallback for a GET/HEAD request, or undefined when the server should answer 404. `decodedPath` is already URL-decoded and normalised (decode exactly once, in the caller). */
  resolve(decodedPath: string, accept: string | undefined): Promise<StaticAsset | undefined>;
}

/**
 * Where the built web app lives: `GPTDBA_WEB_DIST` when set (must contain index.html, otherwise the start fails so a
 * wrong path is noticed), else the default location next to the server build when it exists, else not served.
 */
export function resolveWebDist(env: Record<string, string | undefined>, defaultDir: string): string | undefined {
  const explicit = env.GPTDBA_WEB_DIST?.trim();
  if (explicit) {
    return explicit;
  }
  try {
    readFileSync(path.join(defaultDir, "index.html"));
    return defaultDir;
  } catch {
    return undefined;
  }
}

export function createStaticWeb(distDir: string): StaticWeb {
  const root = realpathSync(path.resolve(distDir));
  const index = readFileSync(path.join(root, "index.html")); // fail at startup, not on the first visit

  async function readInside(relative: string): Promise<Buffer | undefined> {
    const target = path.resolve(root, `.${path.sep}${relative}`);
    if (!target.startsWith(root + path.sep)) {
      return undefined;
    }
    try {
      const real = await realpath(target);
      if (!real.startsWith(root + path.sep) || !(await stat(real)).isFile()) {
        return undefined;
      }
      return await readFile(real);
    } catch {
      return undefined;
    }
  }

  const page = (): StaticAsset => ({ body: index, contentType: TYPES[".html"], cacheControl: "no-cache" });

  return {
    async resolve(decoded, accept) {
      if (decoded.includes("\0") || decoded.includes("\\")) {
        return undefined;
      }
      if (decoded === "/" || decoded === "/index.html") {
        return page();
      }
      const ext = path.extname(decoded).toLowerCase();
      const body = await readInside(decoded.replace(/^\/+/, ""));
      if (body) {
        return {
          body,
          contentType: TYPES[ext] ?? "application/octet-stream",
          cacheControl: HASHED_ASSET.test(decoded) ? "public, max-age=31536000, immutable" : "no-cache",
        };
      }
      // Client-side route: only for navigations (HTML), never for assets or API-style requests.
      if (decoded.startsWith("/assets/") || ext !== "" || !(accept ?? "").includes("text/html")) {
        return undefined;
      }
      return page();
    },
  };
}
