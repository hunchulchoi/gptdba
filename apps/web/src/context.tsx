import { createContext, useContext } from "react";
import type { Api } from "./api/endpoints";
import type { LayoutFn } from "./lib/erdLayout";
import type { Tab } from "./lib/tabs";

export interface AppEnv {
  api: Api;
  pollIntervalMs: number;
  /** ERD canvas: auto layout engine and the debounce before a layout save (injectable for tests). */
  erd: { layout: LayoutFn; saveDebounceMs: number };
}

export const EnvContext = createContext<AppEnv | undefined>(undefined);

export function useEnv(): AppEnv {
  const env = useContext(EnvContext);
  if (!env) {
    throw new Error("EnvContext missing");
  }
  return env;
}

export interface TabsApi {
  tabs: Tab[];
  open(tab: Tab): void;
  close(path: string): Tab[];
  clear(): void;
}

export const TabsContext = createContext<TabsApi | undefined>(undefined);

export function useTabs(): TabsApi {
  const t = useContext(TabsContext);
  if (!t) {
    throw new Error("TabsContext missing");
  }
  return t;
}
