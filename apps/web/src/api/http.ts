/** Failure of an API call. `status` is 0 for network failures (`code: "NETWORK"`). */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Parsed JSON body of the failed response (e.g. `current` of a 409 VERSION_CONFLICT). */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Http {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  /** multipart/form-data upload (the browser sets the boundary; no JSON content-type). */
  upload<T>(path: string, form: FormData): Promise<T>;
}

// Web-local guard: core is CJS and is imported for types only.
function readApiError(value: unknown): { code: string; message: string } | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const v = value as { code?: unknown; message?: unknown };
  return typeof v.code === "string" && typeof v.message === "string" ? { code: v.code, message: v.message } : undefined;
}

export function createHttp(fetchImpl: FetchLike = (input, init) => fetch(input, init)): Http {
  async function request<T>(method: string, path: string, body?: unknown, form?: FormData): Promise<T> {
    const init: RequestInit = { method, credentials: "same-origin", headers: { accept: "application/json" } };
    if (form !== undefined) {
      init.body = form;
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { ...init.headers, "content-type": "application/json" };
    }
    let response: Response;
    try {
      response = await fetchImpl(path, init);
    } catch {
      throw new ApiRequestError(0, "NETWORK", "Network error");
    }
    if (response.ok) {
      if (response.status === 204) {
        return undefined as T;
      }
      try {
        return (await response.json()) as T;
      } catch {
        throw new ApiRequestError(response.status, `HTTP_${response.status}`, `HTTP ${response.status}`);
      }
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      parsed = undefined;
    }
    const apiError = readApiError(parsed);
    throw new ApiRequestError(response.status, apiError?.code ?? `HTTP_${response.status}`, apiError?.message ?? `HTTP ${response.status}`, parsed);
  }
  return {
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    put: (path, body) => request("PUT", path, body),
    patch: (path, body) => request("PATCH", path, body),
    delete: (path) => request("DELETE", path),
    upload: (path, form) => request("POST", path, undefined, form),
  };
}
