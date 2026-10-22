import { Link, useLocation, useNavigate } from "react-router";
import { useTabs } from "../context";
import { messages } from "../i18n/messages";
import { tabPath } from "../lib/tabs";

export function TabStrip() {
  const { tabs, close } = useTabs();
  const location = useLocation();
  const navigate = useNavigate();
  const here = tabPath(location.pathname + location.search);
  if (tabs.length === 0) {
    return <div className="tabstrip" role="tablist" aria-label={messages.openTabs} />;
  }
  const onClose = (path: string) => {
    const index = tabs.findIndex((t) => t.path === path);
    const remaining = close(path);
    if (path === here) {
      const next = remaining[Math.min(index, remaining.length - 1)];
      navigate(next ? (next.url ?? next.path) : "/");
    }
  };
  return (
    <div className="tabstrip" role="tablist" aria-label={messages.openTabs}>
      {tabs.map((tab) => (
        <div key={tab.path} className={tab.path === here ? "tab active" : "tab"} role="presentation">
          <Link role="tab" aria-selected={tab.path === here} to={tab.url ?? tab.path} title={tab.title}>
            {tab.title}
          </Link>
          <button type="button" className="tab-close" aria-label={messages.closeTab(tab.title)} onClick={() => onClose(tab.path)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
