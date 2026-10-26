const enc = encodeURIComponent;

export function withCollection(path: string, collection: string | null | undefined): string {
  return collection ? `${path}?collection=${enc(collection)}` : path;
}

export function searchUrl(cid: string, q: string, kinds: readonly string[] = []): string {
  const params = new URLSearchParams({ q });
  if (kinds.length > 0) {
    params.set("kind", kinds.join(","));
  }
  return `/c/${enc(cid)}/search?${params.toString()}`;
}

export const urls = {
  search: searchUrl,
  home: () => "/",
  adminConnections: () => "/admin/connections",
  adminNewConnection: () => "/admin/connections/new",
  adminUsers: () => "/admin/users",
  adminAudit: () => "/admin/audit",
  account: () => "/account",
  compare: () => "/compare",
  compareNew: () => "/compare/new",
  compareEdit: (id: string) => `/compare/${enc(id)}/edit`,
  /** Comparison result; the collection pair stays in the URL once chosen. */
  comparison: (id: string, o: { base?: string; target?: string; kind?: string; change?: string; object?: string } = {}) => {
    const params = new URLSearchParams();
    for (const k of ["base", "target", "kind", "change", "object"] as const) {
      if (o[k]) params.set(k, o[k] as string);
    }
    const q = params.toString();
    return `/compare/${enc(id)}${q ? `?${q}` : ""}`;
  },
  settings: (cid: string, tab?: string) => `/c/${enc(cid)}/settings${tab ? `?tab=${tab}` : ""}`,
  login: (next?: string) => (next ? `/login?next=${enc(next)}` : "/login"),
  connection: (cid: string, col?: string | null) => withCollection(`/c/${enc(cid)}`, col),
  schema: (cid: string, schema: string, col?: string | null) => withCollection(`/c/${enc(cid)}/s/${enc(schema)}`, col),
  diagrams: (cid: string) => `/c/${enc(cid)}/d`,
  diagram: (cid: string, did: string, col?: string | null) => withCollection(`/c/${enc(cid)}/d/${enc(did)}`, col),
  /** Ad-hoc ERD around one object (not saved). */
  erd: (cid: string, oid: string, depth: 0 | 1 | 2 = 1, col?: string | null, view: { dir?: string; disc?: boolean; dep?: boolean } = {}) => {
    const params = new URLSearchParams({ around: oid, depth: String(depth) });
    if (view.dir && view.dir !== "both") {
      params.set("dir", view.dir);
    }
    if (view.disc === false) {
      params.set("disc", "0");
    }
    if (view.dep) {
      params.set("dep", "1");
    }
    if (col) {
      params.set("collection", col);
    }
    return `/c/${enc(cid)}/erd?${params.toString()}`;
  },
  tag: (cid: string, tag: string, col?: string | null) => withCollection(`/c/${enc(cid)}/tags/${enc(tag)}`, col),
  /** Object keys tab with the relation add form open (ERD side panel "관계 추가"). */
  addRelation: (cid: string, oid: string, col?: string | null) => `/c/${enc(cid)}/o/${enc(oid)}?${col ? `collection=${enc(col)}&` : ""}tab=keys&addRelation=1`,
  /** Schema changes between two collections; every part is optional (defaults: latest vs previous). */
  changes: (cid: string, o: { from?: string; to?: string; kind?: string; change?: string; object?: string } = {}) => {
    const params = new URLSearchParams();
    for (const key of ["from", "to", "kind", "change", "object"] as const) {
      if (o[key]) params.set(key, o[key] as string);
    }
    const q = params.toString();
    return `/c/${enc(cid)}/changes${q ? `?${q}` : ""}`;
  },
  glossary: () => "/glossary",
  naming: (cid: string) => `/c/${enc(cid)}/naming`,
  sensitive: (cid: string) => `/c/${enc(cid)}/sensitive`,
  classification: (cid: string) => `/c/${enc(cid)}/classification`,
  /** The 소스 근거 section of an object's dependency tab. */
  objectEvidence: (cid: string, oid: string, col?: string | null) => `/c/${enc(cid)}/o/${enc(oid)}?${col ? `collection=${enc(col)}&` : ""}tab=deps#evidence`,
  object: (cid: string, oid: string, col?: string | null) => withCollection(`/c/${enc(cid)}/o/${enc(oid)}`, col),
};
