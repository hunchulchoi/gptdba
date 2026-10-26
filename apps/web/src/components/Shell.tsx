import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Outlet, useLocation, useNavigate, useSearchParams } from "react-router";
import { ApiRequestError } from "../api/http";
import { TabsContext, useEnv, useTabs } from "../context";
import { adminMessages, badgeLabels, compareMessages, classificationMessages, glossaryMessages, messages, namingMessages, sensitiveMessages } from "../i18n/messages";
import { forgetErdState } from "../lib/erdState";
import { addTab, closeTab, loadTabs, saveTabs, type Tab } from "../lib/tabs";
import { searchUrl, urls } from "../lib/urls";
import { isActiveRun, useCollectionRaw, useCollectionWatcher, useConnections, useLatestCollection, useMe } from "../queries";
import { TabStrip } from "./TabStrip";
import { useRouteIds } from "../routeIds";
import { Loading, QueryError } from "./QueryError";
import { Tree } from "./Tree";
import { Logo } from "./Logo";
import { BookText, CircleUser, GitCompareArrows, LogOut, Network, Settings, ShieldAlert, SpellCheck, Tags } from "lucide-react";

/** Tabs are stored per signed-in user (titles reveal object names); the frame renders at once, screens wait for the user. */
export function Shell() {
  const me = useMe();
  const userId = me.data?.user.id;
  const [store, setStore] = useState<{ owner?: string; tabs: Tab[] }>({ tabs: [] });
  if (userId !== undefined && store.owner !== userId) {
    // Derived state: (re)load when the signed-in identity appears or changes.
    setStore({ owner: userId, tabs: loadTabs(userId) });
  }
  const tabs = store.owner === userId ? store.tabs : [];
  useEffect(() => {
    if (store.owner !== undefined) {
      saveTabs(store.owner, store.tabs);
    }
  }, [store]);
  // A tab that closed (or was pushed out by the tab limit) takes its stored ERD view with it. Runs after the closed
  // screen unmounted, whose last flush would otherwise bring the entry back.
  const prevTabs = useRef<{ owner?: string; paths: string[] }>({ paths: [] });
  useEffect(() => {
    const before = prevTabs.current;
    if (before.owner !== undefined && before.owner === store.owner) {
      for (const path of before.paths) {
        if (!store.tabs.some((t) => t.path === path)) {
          forgetErdState(before.owner, path);
        }
      }
    }
    prevTabs.current = { owner: store.owner, paths: store.tabs.map((t) => t.path) };
  }, [store]);
  const open = useCallback((tab: Tab) => setStore((prev) => (prev.owner === undefined ? prev : { ...prev, tabs: addTab(prev.tabs, tab) })), []);
  const close = useCallback(
    (path: string) => {
      const next = closeTab(tabs, path);
      setStore((prev) => ({ ...prev, tabs: next }));
      return next;
    },
    [tabs],
  );
  const clear = useCallback(() => setStore((prev) => ({ ...prev, tabs: [] })), []);
  const api = useMemo(() => ({ tabs, open, close, clear }), [tabs, open, close, clear]);
  const { cid } = useRouteIds();
  useCollectionWatcher(cid);
  const [params] = useSearchParams();
  const location = useLocation();
  const past = params.get("collection");
  const { valid } = useCollectionRaw();
  const latestParams = new URLSearchParams(params);
  latestParams.delete("collection");
  const latestSearch = latestParams.toString();

  return (
    <TabsContext.Provider value={api}>
      <div className="shell">
        <Header cid={cid} />
        <div className="shell-body">
          <aside className="sidebar">
            <Tree />
          </aside>
          <div className="content">
            <TabStrip />
            {past ? (
              <div className="banner" role="status">
                <strong>{messages.viewingPast}</strong>{" "}
                <Link to={location.pathname + (latestSearch ? `?${latestSearch}` : "")}>{messages.goLatest}</Link>
              </div>
            ) : null}
            <main className="main">
              {me.isPending ? (
                <Loading />
              ) : me.isError ? (
                <QueryError error={me.error} onRetry={() => void me.refetch()} />
              ) : valid ? (
                <Outlet />
              ) : (
                <p role="alert" className="state state-error">
                  {messages.collectionNotFound}
                </p>
              )}
            </main>
          </div>
        </div>
      </div>
    </TabsContext.Provider>
  );
}

function Header({ cid }: { cid: string | undefined }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const me = useMe().data;
  const connections = useConnections().data?.connections ?? [];
  const { clear } = useTabs();
  // Only a confirmed logout (204) or an already-dead session (401) leaves; otherwise the cookie may still be valid.
  const leave = () => {
    clear();
    client.clear();
    navigate(urls.login(), { replace: true });
  };
  const logout = useMutation({
    mutationFn: () => api.logout(),
    onSuccess: leave,
    onError: (error) => {
      if (error instanceof ApiRequestError && error.status === 401) {
        leave();
      }
    },
  });
  return (
    <header className="header">
      <Link to="/" className="brand">
        <Logo size={22} />
        <span>{messages.appName}</span>
      </Link>
      <select
        aria-label={messages.switchConnection}
        value={cid && connections.some((c) => c.id === cid) ? cid : ""}
        onChange={(e) => navigate(e.target.value ? urls.connection(e.target.value) : urls.home())}
      >
        <option value="">{messages.chooseConnection}</option>
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      {cid ? <StatusBadge cid={cid} /> : null}
      {cid ? <SearchBox cid={cid} /> : null}
      {cid ? <Link to={urls.diagrams(cid)}><Network size={15} className="nav-icon" />{messages.diagramsLink}</Link> : null}
      {cid ? <Link to={urls.sensitive(cid)}><ShieldAlert size={15} className="nav-icon" />{sensitiveMessages.nav}</Link> : null}
      {cid ? <Link to={urls.classification(cid)}><Tags size={15} className="nav-icon" />{classificationMessages.nav}</Link> : null}
      {cid ? <Link to={urls.naming(cid)}><SpellCheck size={15} className="nav-icon" />{namingMessages.nav}</Link> : null}
      <Link to={urls.glossary()}><BookText size={15} className="nav-icon" />{glossaryMessages.nav}</Link>
      <Link to={urls.compare()}><GitCompareArrows size={15} className="nav-icon" />{compareMessages.nav}</Link>
      <span className="spacer" />
      {me?.user.isSystemAdmin ? <Link to={urls.adminConnections()}><Settings size={15} className="nav-icon" />{adminMessages.adminLink}</Link> : null}
      {me ? (
        <Link to={urls.account()} className="user">
          <CircleUser size={15} className="nav-icon" />{me.user.displayName}
        </Link>
      ) : null}
      <button type="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
        <LogOut size={15} className="nav-icon" />{messages.logout}
      </button>
      {logout.isError && !(logout.error instanceof ApiRequestError && logout.error.status === 401) ? (
        <span role="alert" className="state-error">
          {messages.logoutFailed}
        </span>
      ) : null}
    </header>
  );
}

const TYPING = /^(INPUT|TEXTAREA|SELECT)$/;

/** Header search scoped to the current connection; `/` focuses it unless the user is typing somewhere. */
function SearchBox({ cid }: { cid: string }) {
  const navigate = useNavigate();
  const ref = useRef<HTMLInputElement>(null);
  const { search } = useRouteIds();
  const [params] = useSearchParams();
  const urlQ = search ? (params.get("q") ?? "") : "";
  const urlKind = search ? (params.get("kind") ?? "") : "";
  const [text, setText] = useState(urlQ);
  useEffect(() => setText(urlQ), [urlQ]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) {
        return;
      }
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && (TYPING.test(target.tagName) || target.isContentEditable)) {
        return;
      }
      e.preventDefault();
      ref.current?.focus();
      ref.current?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = text.trim();
    if (q !== "") {
      navigate(searchUrl(cid, q, urlKind ? urlKind.split(",") : []));
    }
  };
  return (
    <form role="search" className="searchbox" onSubmit={submit}>
      <input ref={ref} type="search" aria-label={messages.searchLabel} placeholder={messages.searchPlaceholder} maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
    </form>
  );
}

export function StatusBadge({ cid }: { cid: string }) {
  const query = useLatestCollection(cid);
  const latest = query.data?.collections[0];
  if (!query.isSuccess) {
    return null;
  }
  if (!latest) {
    return <span className="badge badge-none">{badgeLabels.none}</span>;
  }
  const kind = isActiveRun(latest) ? "active" : latest.status === "failed" ? "failed" : "succeeded";
  return <span className={`badge badge-${kind}`}>{badgeLabels[kind]}</span>;
}
