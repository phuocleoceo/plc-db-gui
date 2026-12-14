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
  /** VS Code-style preview tab: replaced on next single-click, pinned on edit/double-click (U-41). */
  isPreview?: boolean;
}

interface WorkspaceState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  splitTabId: string | null;
  /** Recently closed tabs for `Mod+Shift+T` reopen (U-22). */
  closedTabs: WorkspaceTab[];
  /** LRU order of tab IDs so at most 5 recent inactive tabs stay mounted (U-42). */
  lruTabIds: string[];

  openTab: (tab: Omit<WorkspaceTab, "id"> & { id?: string }) => string;
  openTableTab: (params: {
    sessionId: string;
    connectionId: string;
    schema: string | null;
    table: string;
    initialFilters?: ColumnFilter[];
    preview?: boolean;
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
  reopenLastClosedTab: () => void;
  pinTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  toggleSplitTab: (tabId: string | null) => void;
  setTabDirty: (tabId: string, dirty: boolean) => void;
  markTabSaved: (tabId: string) => void;
  updateTabSql: (tabId: string, sql: string) => void;
  restoreDrafts: (sessionId: string, connectionId: string) => Promise<void>;
}

let tabCounter = 1;
const MAX_CLOSED_HISTORY = 20;
const MAX_LRU_MOUNTED = 5;

// U-14: Debounced draft persistence (1.2s) instead of IPC write on every keystroke
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleDraftSave(tab: WorkspaceTab, sql: string) {
  const prev = draftTimers.get(tab.id);
  if (prev) clearTimeout(prev);
  draftTimers.set(
    tab.id,
    setTimeout(() => {
      draftTimers.delete(tab.id);
      void api
        .saveWorkspaceDraft({
          tabId: tab.id,
          connectionId: tab.connectionId,
          title: tab.title,
          sql,
          updatedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    }, 1200),
  );
}

function touchLru(list: string[], tabId: string): string[] {
  const filtered = list.filter((id) => id !== tabId);
  return [tabId, ...filtered].slice(0, MAX_LRU_MOUNTED);
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  splitTabId: null,
  closedTabs: [],
  lruTabIds: [],

  openTab: (tabInput) => {
    const id = tabInput.id ?? `tab-${Date.now()}-${tabCounter++}`;
    const newTab: WorkspaceTab = { ...tabInput, id };
    set((state) => {
      // U-41: If opening a preview tab, replace the existing preview tab (if clean)
      if (newTab.isPreview) {
        const previewIdx = state.tabs.findIndex((t) => t.isPreview && !t.dirty);
        if (previewIdx >= 0) {
          const nextTabs = [...state.tabs];
          const replacedId = nextTabs[previewIdx].id;
          nextTabs[previewIdx] = newTab;
          return {
            tabs: nextTabs,
            activeTabId: id,
            splitTabId: state.splitTabId === replacedId ? id : state.splitTabId,
            lruTabIds: touchLru(
              state.lruTabIds.filter((tid) => tid !== replacedId),
              id,
            ),
          };
        }
      }
      return {
        tabs: [...state.tabs, newTab],
        activeTabId: id,
        lruTabIds: touchLru(state.lruTabIds, id),
      };
    });
    return id;
  },

  openTableTab: ({ sessionId, connectionId, schema, table, initialFilters, preview = false }) => {
    const existing = get().tabs.find(
      (t) =>
        t.kind === "table" &&
        t.sessionId === sessionId &&
        t.schema === schema &&
        t.table === table &&
        !initialFilters?.length,
    );
    if (existing) {
      set((state) => ({
        tabs: !preview && existing.isPreview
          ? state.tabs.map((t) => (t.id === existing.id ? { ...t, isPreview: false } : t))
          : state.tabs,
        activeTabId: existing.id,
        lruTabIds: touchLru(state.lruTabIds, existing.id),
      }));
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
      isPreview: preview,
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
      set((state) => ({
        activeTabId: existing.id,
        lruTabIds: touchLru(state.lruTabIds, existing.id),
      }));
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
    const pendingTimer = draftTimers.get(tabId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      draftTimers.delete(tabId);
    }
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
      const nextClosed = closing
        ? [closing, ...state.closedTabs].slice(0, MAX_CLOSED_HISTORY)
        : state.closedTabs;
      const nextLru = state.lruTabIds.filter((id) => id !== tabId);
      return {
        tabs: nextTabs,
        activeTabId: nextActive,
        splitTabId: nextSplit,
        closedTabs: nextClosed,
        lruTabIds: nextActive ? touchLru(nextLru, nextActive) : nextLru,
      };
    });
  },

  reopenLastClosedTab: () => {
    const state = get();
    if (state.closedTabs.length === 0) return;
    const [last, ...rest] = state.closedTabs;
    const restored: WorkspaceTab = { ...last, dirty: false, isPreview: false };
    set({
      closedTabs: rest,
      tabs: [...state.tabs, restored],
      activeTabId: restored.id,
      lruTabIds: touchLru(state.lruTabIds, restored.id),
    });
  },

  pinTab: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, isPreview: false } : t)),
    })),

  setActiveTab: (tabId) =>
    set((state) => ({
      activeTabId: tabId,
      lruTabIds: touchLru(state.lruTabIds, tabId),
    })),

  toggleSplitTab: (tabId) =>
    set((state) => ({
      splitTabId: state.splitTabId === tabId ? null : tabId,
      lruTabIds: tabId ? touchLru(state.lruTabIds, tabId) : state.lruTabIds,
    })),

  setTabDirty: (tabId, dirty) =>
    set((state) => {
      const cur = state.tabs.find((t) => t.id === tabId);
      if (!cur || cur.dirty === dirty) return state;
      return {
        tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, dirty } : t)),
      };
    }),

  markTabSaved: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, dirty: false } : t)),
    })),

  updateTabSql: (tabId, sql) => {
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId ? { ...t, sql, dirty: true, isPreview: false } : t,
      ),
    }));
    const tab = get().tabs.find((t) => t.id === tabId);
    if (tab && tab.kind === "query") {
      scheduleDraftSave(tab, sql);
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
