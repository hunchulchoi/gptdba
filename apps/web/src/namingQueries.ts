import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { NamingExceptionWriteDto, NamingViolationDto } from "@gptdba/core";
import type { NamingFilters } from "./api/endpoints";
import { useEnv } from "./context";

export const NAMING_PAGE_SIZE = 100;
export const namingKey = (cid: string) => ["conn", cid, "naming"];

export function useNaming(cid: string, f: NamingFilters) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: [...namingKey(cid), f.status ?? "open", f.rule ?? null, f.severity ?? null, f.schema ?? null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.naming(cid, { ...f, limit: NAMING_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useNamingExceptions(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  const done = () => {
    void client.invalidateQueries({ queryKey: namingKey(cid) });
    void client.invalidateQueries({ queryKey: ["conn", cid, "object-naming"] });
  };
  return {
    approve: useMutation({ mutationFn: (body: NamingExceptionWriteDto) => api.approveNamingExceptions(cid, body), onSettled: done }),
    revoke: useMutation({
      mutationFn: async (items: { columnId: string; rule: string }[]) => {
        for (const i of items) await api.revokeNamingException(cid, i);
      },
      onSettled: done,
    }),
  };
}

/** Pages read per object (bounded): the list API filters by schema, not by object. */
export const OBJECT_NAMING_PAGES = 5;
const OBJECT_NAMING_LIMIT = 200;

/**
 * Open violations of one object's columns, grouped by column id. The naming API has no object filter, so this reads the
 * object's schema (status=open) in at most OBJECT_NAMING_PAGES pages and filters client-side. Failures mean "no marks".
 */
export function useObjectNaming(cid: string, schemaName: string, oid: string, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({
    queryKey: ["conn", cid, "object-naming", schemaName, oid],
    enabled,
    retry: false,
    queryFn: async (): Promise<Map<string, NamingViolationDto[]>> => {
      const byColumn = new Map<string, NamingViolationDto[]>();
      let cursor: string | undefined;
      for (let i = 0; i < OBJECT_NAMING_PAGES; i++) {
        const page = await api.naming(cid, { status: "open", schema: schemaName, limit: OBJECT_NAMING_LIMIT, ...(cursor ? { cursor } : {}) });
        for (const v of page.violations) {
          if (v.objectId === oid) byColumn.set(v.columnId, [...(byColumn.get(v.columnId) ?? []), v]);
        }
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return byColumn;
    },
  });
}

export function useTermColumns(cid: string, term: string, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "term-columns", term], enabled, queryFn: () => api.termColumns(cid, term) });
}
