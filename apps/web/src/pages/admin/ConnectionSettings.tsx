import { Link, useSearchParams } from "react-router";
import { Forbidden } from "../../components/Forbidden";
import { Loading, QueryError } from "../../components/QueryError";
import { adminMessages as t } from "../../i18n/messages";
import { levelAtLeast } from "../../lib/levels";
import { urls } from "../../lib/urls";
import { useConnection, useLevel, useMe, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ConnectionForm } from "./ConnectionForm";
import { DangerTab } from "./DangerTab";
import { ExclusionsTab } from "./ExclusionsTab";
import { PermissionsTab } from "./PermissionsTab";
import { ClassificationTab } from "./ClassificationTab";
import { SemanticTab } from "./SemanticTab";
import { TestButton } from "./TestButton";

type TabId = "info" | "exclusions" | "permissions" | "semantic" | "classification" | "danger";

/** Which tabs the signed-in user may use: the API rights behind each (PATCH admin, PUT exclusions edit, permissions admin, archive/delete system admin). */
export function visibleTabs(level: string | undefined, isSystemAdmin: boolean): TabId[] {
  const tabs: TabId[] = [];
  if (levelAtLeast(level, "admin")) tabs.push("info");
  if (levelAtLeast(level, "edit")) tabs.push("exclusions");
  if (levelAtLeast(level, "admin")) tabs.push("permissions");
  if (levelAtLeast(level, "admin")) tabs.push("semantic");
  if (levelAtLeast(level, "admin")) tabs.push("classification");
  if (isSystemAdmin) tabs.push("danger");
  return tabs;
}

const tabLabels: Record<TabId, string> = { info: t.tabInfo, exclusions: t.tabExclusions, permissions: t.tabPermissions, semantic: t.tabSemantic, classification: t.tabClassification, danger: t.tabDanger };

export function ConnectionSettings() {
  const { cid = "" } = useRouteIds();
  const me = useMe();
  const level = useLevel(cid);
  const connection = useConnection(cid);
  const [params] = useSearchParams();
  useRegisterTab(connection.data ? t.settingsTitle(connection.data.name) : undefined);
  if (me.isPending || connection.isPending) return <Loading />;
  if (connection.isError) return <QueryError error={connection.error} onRetry={() => void connection.refetch()} />;
  const tabs = visibleTabs(level, me.data?.user.isSystemAdmin ?? false);
  if (tabs.length === 0) return <Forbidden />;
  const requested = params.get("tab");
  // A `?tab=` the user may not see falls back to the first visible tab.
  const tab = tabs.find((x) => x === requested) ?? tabs[0];
  const c = connection.data;
  return (
    <section>
      <h1>{t.settingsTitle(c.name)}</h1>
      <nav className="objtabs" aria-label={t.settingsTabs}>
        {tabs.map((x) => (
          <Link key={x} to={urls.settings(cid, x)} className={x === tab ? "active" : undefined} aria-current={x === tab ? "page" : undefined}>
            {tabLabels[x]}
          </Link>
        ))}
      </nav>
      {tab === "info" ? (
        <>
          <TestButton cid={cid} />
          <ConnectionForm key={c.id} initial={c} onSaved={() => undefined} />
        </>
      ) : null}
      {tab === "exclusions" ? <ExclusionsTab cid={cid} /> : null}
      {tab === "permissions" ? <PermissionsTab cid={cid} /> : null}
      {tab === "semantic" ? <SemanticTab cid={cid} /> : null}
      {tab === "classification" ? <ClassificationTab cid={cid} /> : null}
      {tab === "danger" ? <DangerTab connection={c} /> : null}
    </section>
  );
}
