import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { createExporter, saveBlob as defaultSaveBlob, type SaveBlobFn } from "./api/export";
import { Route, Routes, useLocation, useNavigate } from "react-router";
import { createApi } from "./api/endpoints";
import { ApiRequestError, createHttp, type FetchLike } from "./api/http";
import { Shell } from "./components/Shell";
import { EnvContext } from "./context";
import { elkLayout, type LayoutFn } from "./lib/erdLayout";
import { urls } from "./lib/urls";
import { ConnectionGate } from "./pages/ConnectionGate";
import { ConnectionList } from "./pages/ConnectionList";
import { ConnectionOverview } from "./pages/ConnectionOverview";
import { ChangesPage } from "./pages/changes/ChangesPage";
import { Login } from "./pages/Login";
import { NotFound } from "./pages/NotFound";
import { ObjectPage } from "./pages/ObjectPage";
import { TagPage } from "./pages/TagPage";
import { SearchPage } from "./pages/SearchPage";
import { SchemaPage } from "./pages/SchemaPage";
import { DiagramList } from "./pages/erd/DiagramList";
import { DiagramPage } from "./pages/erd/DiagramPage";
import { AroundPage } from "./pages/erd/AroundPage";
import { Account } from "./pages/Account";
import { AdminConnections } from "./pages/admin/AdminConnections";
import { AdminGate } from "./pages/admin/AdminGate";
import { ConnectionSettings } from "./pages/admin/ConnectionSettings";
import { NewConnection } from "./pages/admin/NewConnection";
import { UsersAdmin } from "./pages/admin/UsersAdmin";

export interface AppProps {
  /** Injected in tests; defaults to the global fetch. */
  fetch?: FetchLike;
  /** Poll interval while a collection runs (default 2s). */
  pollIntervalMs?: number;
  /** ERD auto layout (ELK by default). */
  erdLayout?: LayoutFn;
  /** Debounce before an owner's ERD layout changes are saved (default 1s). */
  layoutSaveDebounceMs?: number;
  /** Browser save step of an export (default: a[download]); injectable for tests. */
  saveBlob?: SaveBlobFn;
  /** Test hook: receives the QueryClient (to inspect caches). */
  onClient?: (client: QueryClient) => void;
}

/** Must be rendered inside a Router (BrowserRouter in main.tsx, MemoryRouter in tests). */
export function App({ fetch: fetchImpl, pollIntervalMs = 2000, erdLayout = elkLayout, layoutSaveDebounceMs = 1000, onClient, saveBlob: saveBlobImpl = defaultSaveBlob }: AppProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const navigateRef = useRef(navigate);
  const locationRef = useRef(location);
  navigateRef.current = navigate;
  locationRef.current = location;

  const { client, env } = useMemo(() => {
    // Any 401 (session expired / not signed in) sends the user to the login screen and back afterwards.
    const onError = (error: unknown) => {
      if (error instanceof ApiRequestError && error.status === 401) {
        const here = locationRef.current;
        if (here.pathname !== "/login") {
          navigateRef.current(urls.login(here.pathname + here.search), { replace: true });
        }
      }
    };
    const queryClient = new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 10_000 } },
    });
    onClient?.(queryClient);
    return { client: queryClient, env: { api: createApi(createHttp(fetchImpl)), exportDefinitions: createExporter(fetchImpl), saveBlob: saveBlobImpl, pollIntervalMs, erd: { layout: erdLayout, saveDebounceMs: layoutSaveDebounceMs } } };
  }, [fetchImpl, pollIntervalMs, erdLayout, layoutSaveDebounceMs, saveBlobImpl]);

  return (
    <QueryClientProvider client={client}>
      <EnvContext.Provider value={env}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Shell />}>
            <Route path="/" element={<ConnectionList />} />
            <Route path="/c/:cid" element={<ConnectionGate />}>
              <Route index element={<ConnectionOverview />} />
              <Route path="s/:schema" element={<SchemaPage />} />
              <Route path="search" element={<SearchPage />} />
              <Route path="o/:oid" element={<ObjectPage />} />
              <Route path="tags/:tag" element={<TagPage />} />
              <Route path="d" element={<DiagramList />} />
              <Route path="d/:did" element={<DiagramPage />} />
              <Route path="erd" element={<AroundPage />} />
              <Route path="changes" element={<ChangesPage />} />
              <Route path="settings" element={<ConnectionSettings />} />
            </Route>
            <Route path="/admin" element={<AdminGate />}>
              <Route path="connections" element={<AdminConnections />} />
              <Route path="connections/new" element={<NewConnection />} />
              <Route path="users" element={<UsersAdmin />} />
            </Route>
            <Route path="/account" element={<Account />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </EnvContext.Provider>
    </QueryClientProvider>
  );
}
