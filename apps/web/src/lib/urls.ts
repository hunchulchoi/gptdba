const enc = encodeURIComponent;

export function withCollection(path: string, collection: string | null | undefined): string {
  return collection ? `${path}?collection=${enc(collection)}` : path;
}

export const urls = {
  home: () => "/",
  login: (next?: string) => (next ? `/login?next=${enc(next)}` : "/login"),
  connection: (cid: string, col?: string | null) => withCollection(`/c/${enc(cid)}`, col),
  schema: (cid: string, schema: string, col?: string | null) => withCollection(`/c/${enc(cid)}/s/${enc(schema)}`, col),
  object: (cid: string, oid: string, col?: string | null) => withCollection(`/c/${enc(cid)}/o/${enc(oid)}`, col),
};
