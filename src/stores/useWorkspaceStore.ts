import { create } from "zustand";
import { api, type ColumnFilter } from "../lib/bindings";

export type WorkspaceTabKind = "table" | "query" | "structure" | "redis" | "mongo";

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  sessionId: string;
  connectionId: string;
  database?: string | null;
  schema?: string | null;
  table?: string | null;
  sql?: string;
  savedScriptId?: string | null;
  initialFilters?: ColumnFilter[];
  dirty?: boolean;
}

interface WorkspaceState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  splitTabId: string | null;

  openTab: (tab: Omit<WorkspaceTab, "id"> & { id?: string }) => string;
  openTableTab: (params: {
    sessionId: string;
    connectionId: string;
    schema: string | null;
    table: string;
    initialFilters?: ColumnFilter[];
  }) => string;
  openStructureTab: (params: {
    sessionId: string;
    connectionId: string;
    schema: string | null;
    table: string;
  }) => string;
  openQueryTab: (params: {
    sessionId: string;
    connectionId: string;
    title?: string;
    sql?: string;
    savedScriptId?: string | null;
  }) => string;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  toggleSplitTab: (tabId: string | null) => void;
  updateTabSql: (tabId: string, sql: string) => void;
  restoreDrafts: (sessionId: string, connectionId: string) => Promise<void>;
}

let tabCounter = 1;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  splitTabId: null,

  openTab: (tabInput) => {
    const id = tabInput.id ?? `tab-${Date.now()}-${tabCounter++}`;
    const newTab: WorkspaceTab = { ...tabInput, id };
    set((state) => ({
      tabs: [...state.tabs, newTab],
      activeTabId: id,
    }));
    return id;
  },

  openTableTab: ({ sessionId, connectionId, schema, table, initialFilters }) => {
    const existing = get().tabs.find(
      (t) =>
        t.kind === "table" &&
        t.sessionId === sessionId &&
        t.schema === schema &&
        t.table === table &&
        !initialFilters?.length,
    );
    if (existing) {
      set({ activeTabId: existing.id });
      return existing.id;
    }
    return get().openTab({
      kind: "table",
      title: schema ? `${schema}.${table}` : table,
      sessionId,
      connectionId,
      schema,
      table,
      initialFilters,
    });
  },

  openStructureTab: ({ sessionId, connectionId, schema, table }) => {
    const existing = get().tabs.find(
      (t) =>
        t.kind === "structure" &&
        t.sessionId === sessionId &&
        t.schema === schema &&
        t.table === table,
    );
    if (existing) {
      set({ activeTabId: existing.id });
      return existing.id;
    }
    return get().openTab({
      kind: "structure",
      title: `${table} (Structure)`,
      sessionId,
      connectionId,
      schema,
      table,
    });
  },

  openQueryTab: ({ sessionId, connectionId, title, sql = "", savedScriptId = null }) => {
    const queryCount = get().tabs.filter((t) => t.kind === "query").length + 1;
    return get().openTab({
      kind: "query",
      title: title ?? `Query ${queryCount}`,
      sessionId,
      connectionId,
      sql,
      savedScriptId,
      dirty: false,
    });
  },

  closeTab: (tabId) => {
    const closing = get().tabs.find((t) => t.id === tabId);
    if (closing?.kind === "query") {
      void api.deleteWorkspaceDraft(tabId).catch(() => undefined);
    }
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      const nextTabs = state.tabs.filter((t) => t.id !== tabId);
      let nextActive = state.activeTabId;
      if (state.activeTabId === tabId) {
        nextActive = nextTabs[Math.max(0, idx - 1)]?.id ?? null;
      }
      const nextSplit = state.splitTabId === tabId ? null : state.splitTabId;
      return { tabs: nextTabs, activeTabId: nextActive, splitTabId: nextSplit };
    });
  },

  setActiveTab: (tabId) => set({ activeTabId: tabId }),

  toggleSplitTab: (tabId) =>
    set((state) => ({
      splitTabId: state.splitTabId === tabId ? null : tabId,
    })),

  updateTabSql: (tabId, sql) => {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, sql, dirty: true } : t)),
    }));
    const tab = get().tabs.find((t) => t.id === tabId);
    if (tab && tab.kind === "query") {
      void api
        .saveWorkspaceDraft({
          tabId: tab.id,
          connectionId: tab.connectionId,
          title: tab.title,
          sql,
          updatedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    }
  },

  restoreDrafts: async (sessionId, connectionId) => {
    try {
      const drafts = await api.listWorkspaceDrafts();
      for (const draft of drafts) {
        if (draft.connectionId === connectionId) {
          const exists = get().tabs.some((t) => t.id === draft.tabId);
          if (!exists) {
            get().openTab({
              id: draft.tabId,
              kind: "query",
              title: draft.title,
              sessionId,
              connectionId,
              sql: draft.sql,
              dirty: true,
            });
          }
        }
      }
    } catch {
      // ignore if outside Tauri runtime
    }
  },
}));
