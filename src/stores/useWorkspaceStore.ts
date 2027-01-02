import { create } from "zustand";
import { api, type ColumnFilter } from "../lib/bindings";

export type WorkspaceTabKind =
  | "table"
  | "query"
  | "structure"
  | "redis"
  | "mongo"
  | "diagram"
  | "monitor"
  | "builder";

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  sessionId: string;
  connectionId: string;
  database?: string | null;
  schema?: string | null;
  table?: string | null;
  /**
   * Initial SQL when opening a query tab (and a snapshot for closed tabs).
   * The live editor text is kept in `sqlByTab` so typing doesn't churn `tabs`;
   * read it with `getTabSql` / `selectTabSql`.
   */
  sql?: string;
  savedScriptId?: string | null;
  initialFilters?: ColumnFilter[];
  dirty?: boolean;
  /** VS Code-style preview tab: replaced on next single-click, promoted on edit/double-click (U-41). */
  isPreview?: boolean;
  /** Pinned tabs stay in the left pinned zone and are protected from batch close & middle-click close. */
  pinned?: boolean;
}

export interface BatchCloseResult {
  closedIds: string[];
  skippedDirtyCount: number;
}

interface WorkspaceState {
  tabs: WorkspaceTab[];
  /** Live SQL text per query tab, kept out of `tabs` so keystrokes don't re-render tab consumers. */
  sqlByTab: Record<string, string>;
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
  /** Documents of a MongoDB collection (`tab.database` / `tab.table`). */
  openCollectionTab: (params: {
    sessionId: string;
    connectionId: string;
    database: string;
    collection: string;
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
  openDiagramTab: (params: {
    sessionId: string;
    connectionId: string;
    title?: string;
    schema?: string | null;
    table?: string | null;
  }) => string;
  openMonitorTab: (params: { sessionId: string; connectionId: string; title?: string }) => string;
  openQueryBuilderTab: (params: {
    sessionId: string;
    connectionId: string;
    schema?: string | null;
    title?: string;
  }) => string;
  closeTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => BatchCloseResult;
  closeTabsToLeft: (tabId: string) => BatchCloseResult;
  closeTabsToRight: (tabId: string) => BatchCloseResult;
  closeConnectionTabs: (connectionId: string) => BatchCloseResult;
  /** Force-close tabs belonging to a disconnected session (P0-07). */
  closeTabsForSession: (sessionId: string) => void;
  /** Force-close tabs belonging to a deleted connection (P0-07). */
  closeTabsForConnection: (connectionId: string) => void;
  /** Force-close table/structure tabs for a dropped table/view (P0-07). */
  closeTabsForTable: (sessionId: string, schema: string | null, table: string) => void;
  closeAllTabs: () => BatchCloseResult;
  reopenLastClosedTab: () => void;
  /** Promote a preview tab to a permanent tab (clears `isPreview`). */
  pinTab: (tabId: string) => void;
  /** Toggle pinned state, moving pinned tabs into the left pinned zone. */
  togglePinTab: (tabId: string) => void;
  /** Drag-and-drop reorder within the same pinned/unpinned zone. */
  reorderTabs: (fromId: string, toId: string) => void;
  setActiveTab: (tabId: string) => void;
  toggleSplitTab: (tabId: string | null) => void;
  setTabDirty: (tabId: string, dirty: boolean) => void;
  markTabSaved: (tabId: string) => void;
  updateTabMeta: (tabId: string, patch: Partial<Pick<WorkspaceTab, "title" | "savedScriptId">>) => void;
  updateTabSql: (tabId: string, sql: string) => void;
  renameTableTabs: (
    sessionId: string,
    schema: string | null,
    oldTable: string,
    newTable: string,
  ) => void;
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

function cleanupClosedTabSideEffects(closed: WorkspaceTab[]) {
  for (const tab of closed) {
    const pendingTimer = draftTimers.get(tab.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      draftTimers.delete(tab.id);
    }
    if (tab.kind === "query") {
      void api.deleteWorkspaceDraft(tab.id).catch(() => undefined);
    }
  }
}

/** Current SQL text of a tab (live editor text, falling back to the tab's initial SQL). */
export function selectTabSql(state: Pick<WorkspaceState, "sqlByTab" | "tabs">, tabId: string) {
  const live = state.sqlByTab[tabId];
  if (live !== undefined) return live;
  return state.tabs.find((t) => t.id === tabId)?.sql ?? "";
}

/** Non-reactive read of a tab's current SQL (for event handlers). */
export function getTabSql(tabId: string): string {
  return selectTabSql(useWorkspaceStore.getState(), tabId);
}

/** Copies live SQL into closed tab snapshots so reopen restores the latest text. */
function snapshotSql(tabs: WorkspaceTab[], sqlByTab: Record<string, string>): WorkspaceTab[] {
  return tabs.map((tb) => (sqlByTab[tb.id] !== undefined ? { ...tb, sql: sqlByTab[tb.id] } : tb));
}

function withoutSql(sqlByTab: Record<string, string>, ids: Iterable<string>) {
  let next: Record<string, string> | null = null;
  for (const id of ids) {
    if (id in sqlByTab) {
      next ??= { ...sqlByTab };
      delete next[id];
    }
  }
  return next ?? sqlByTab;
}

function appendClosedTabs(existing: WorkspaceTab[], closed: WorkspaceTab[]): WorkspaceTab[] {
  if (closed.length === 0) return existing;
  const normalized = closed.map((tb) => ({ ...tb, pinned: false }));
  const closedIds = new Set(normalized.map((tb) => tb.id));
  const filteredExisting = existing.filter((tb) => !closedIds.has(tb.id));
  return [...normalized, ...filteredExisting].slice(0, MAX_CLOSED_HISTORY);
}

function touchLru(list: string[], tabId: string): string[] {
  const filtered = list.filter((id) => id !== tabId);
  return [tabId, ...filtered].slice(0, MAX_LRU_MOUNTED);
}

function applyBatchClose(
  state: WorkspaceState,
  candidates: WorkspaceTab[],
  fallbackAnchorId: string | null,
): { nextState: Partial<WorkspaceState>; result: BatchCloseResult } {
  const skippedDirtyCount = candidates.filter((t) => !t.pinned && t.dirty).length;
  const toClose = candidates.filter((t) => !t.pinned && !t.dirty);
  if (toClose.length === 0) {
    return { nextState: {}, result: { closedIds: [], skippedDirtyCount } };
  }

  cleanupClosedTabSideEffects(toClose);

  const closedSet = new Set(toClose.map((t) => t.id));
  const nextTabs = state.tabs.filter((t) => !closedSet.has(t.id));
  const activeStillOpen = state.activeTabId !== null && !closedSet.has(state.activeTabId);

  let nextActive = state.activeTabId;
  if (!activeStillOpen) {
    if (fallbackAnchorId && !closedSet.has(fallbackAnchorId)) {
      nextActive = fallbackAnchorId;
    } else {
      const prevIdx = state.tabs.findIndex((t) => t.id === state.activeTabId);
      const fallback = nextTabs[Math.min(Math.max(0, prevIdx), nextTabs.length - 1)] ?? null;
      nextActive = fallback?.id ?? null;
    }
  }

  const nextSplit =
    state.splitTabId && closedSet.has(state.splitTabId) ? null : state.splitTabId;
  const filteredLru = state.lruTabIds.filter((id) => !closedSet.has(id));
  const nextLru = nextActive ? touchLru(filteredLru, nextActive) : filteredLru;

  return {
    nextState: {
      tabs: nextTabs,
      sqlByTab: withoutSql(state.sqlByTab, closedSet),
      activeTabId: nextActive,
      splitTabId: nextSplit,
      closedTabs: appendClosedTabs(state.closedTabs, snapshotSql(toClose, state.sqlByTab)),
      lruTabIds: nextLru,
    },
    result: {
      closedIds: toClose.map((t) => t.id),
      skippedDirtyCount,
    },
  };
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabs: [],
  sqlByTab: {},
  activeTabId: null,
  splitTabId: null,
  closedTabs: [],
  lruTabIds: [],

  openTab: (tabInput) => {
    const id = tabInput.id ?? `tab-${Date.now()}-${tabCounter++}`;
    const newTab: WorkspaceTab = { ...tabInput, id };
    set((state) => {
      const sqlByTab =
        newTab.sql !== undefined ? { ...state.sqlByTab, [id]: newTab.sql } : state.sqlByTab;
      // U-41: If opening a preview tab, replace the existing clean unpinned preview tab
      if (newTab.isPreview) {
        const previewIdx = state.tabs.findIndex((t) => t.isPreview && !t.dirty && !t.pinned);
        if (previewIdx >= 0) {
          const nextTabs = [...state.tabs];
          const replacedId = nextTabs[previewIdx].id;
          nextTabs[previewIdx] = newTab;
          return {
            tabs: nextTabs,
            sqlByTab: withoutSql(sqlByTab, replacedId === id ? [] : [replacedId]),
            activeTabId: id,
            splitTabId: state.splitTabId === replacedId ? id : state.splitTabId,
            lruTabIds: touchLru(
              state.lruTabIds.filter((tid) => tid !== replacedId),
              id,
            ),
          };
        }
      }
      const nextTabs = newTab.pinned
        ? [
            ...state.tabs.filter((t) => t.pinned),
            { ...newTab, isPreview: false },
            ...state.tabs.filter((t) => !t.pinned),
          ]
        : [...state.tabs, newTab];
      return {
        tabs: nextTabs,
        sqlByTab,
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
        tabs:
          !preview && existing.isPreview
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

  openCollectionTab: ({ sessionId, connectionId, database, collection, preview = false }) => {
    const existing = get().tabs.find(
      (t) =>
        t.kind === "mongo" &&
        t.sessionId === sessionId &&
        t.database === database &&
        t.table === collection,
    );
    if (existing) {
      if (!preview && existing.isPreview) get().pinTab(existing.id);
      get().setActiveTab(existing.id);
      return existing.id;
    }
    return get().openTab({
      kind: "mongo",
      title: `${database}.${collection}`,
      sessionId,
      connectionId,
      database,
      table: collection,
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

  openDiagramTab: ({ sessionId, connectionId, title, schema = null, table = null }) => {
    const diagramCount = get().tabs.filter((t) => t.kind === "diagram").length + 1;
    const defaultTitle = table ? `Diagram: ${table}` : `Diagram ${diagramCount}`;
    return get().openTab({
      kind: "diagram",
      title: title ?? defaultTitle,
      sessionId,
      connectionId,
      schema,
      table,
      dirty: false,
    });
  },

  openMonitorTab: ({ sessionId, connectionId, title = "Server Monitor" }) => {
    const existing = get().tabs.find((t) => t.kind === "monitor" && t.sessionId === sessionId);
    if (existing) {
      set((state) => ({
        activeTabId: existing.id,
        lruTabIds: touchLru(state.lruTabIds, existing.id),
      }));
      return existing.id;
    }
    return get().openTab({
      kind: "monitor",
      title,
      sessionId,
      connectionId,
      dirty: false,
    });
  },

  openQueryBuilderTab: ({ sessionId, connectionId, schema = null, title = "Query Builder" }) => {
    const count = get().tabs.filter((t) => t.kind === "builder").length + 1;
    return get().openTab({
      kind: "builder",
      title: count > 1 ? `${title} ${count}` : title,
      sessionId,
      connectionId,
      schema,
      dirty: false,
    });
  },

  closeTab: (tabId) => {
    const closing = get().tabs.find((t) => t.id === tabId);
    if (!closing) return;
    cleanupClosedTabSideEffects([closing]);
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      const nextTabs = state.tabs.filter((t) => t.id !== tabId);
      let nextActive = state.activeTabId;
      if (state.activeTabId === tabId) {
        nextActive = nextTabs[Math.max(0, idx - 1)]?.id ?? null;
      }
      const nextSplit = state.splitTabId === tabId ? null : state.splitTabId;
      const nextClosed = appendClosedTabs(
        state.closedTabs,
        snapshotSql([closing], state.sqlByTab),
      );
      const nextLru = state.lruTabIds.filter((id) => id !== tabId);
      return {
        tabs: nextTabs,
        sqlByTab: withoutSql(state.sqlByTab, [tabId]),
        activeTabId: nextActive,
        splitTabId: nextSplit,
        closedTabs: nextClosed,
        lruTabIds: nextActive ? touchLru(nextLru, nextActive) : nextLru,
      };
    });
  },

  closeOtherTabs: (tabId) => {
    let result: BatchCloseResult = { closedIds: [], skippedDirtyCount: 0 };
    set((state) => {
      const target = state.tabs.find((t) => t.id === tabId);
      if (!target) return state;
      const candidates = state.tabs.filter((t) => t.id !== tabId);
      const batch = applyBatchClose(state, candidates, target.id);
      result = batch.result;
      return batch.nextState;
    });
    return result;
  },

  closeTabsToLeft: (tabId) => {
    let result: BatchCloseResult = { closedIds: [], skippedDirtyCount: 0 };
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx <= 0) return state;
      const candidates = state.tabs.slice(0, idx);
      const batch = applyBatchClose(state, candidates, tabId);
      result = batch.result;
      return batch.nextState;
    });
    return result;
  },

  closeTabsToRight: (tabId) => {
    let result: BatchCloseResult = { closedIds: [], skippedDirtyCount: 0 };
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1 || idx >= state.tabs.length - 1) return state;
      const candidates = state.tabs.slice(idx + 1);
      const batch = applyBatchClose(state, candidates, tabId);
      result = batch.result;
      return batch.nextState;
    });
    return result;
  },

  closeConnectionTabs: (connectionId) => {
    let result: BatchCloseResult = { closedIds: [], skippedDirtyCount: 0 };
    set((state) => {
      const candidates = state.tabs.filter((t) => t.connectionId === connectionId);
      const batch = applyBatchClose(state, candidates, null);
      result = batch.result;
      return batch.nextState;
    });
    return result;
  },

  closeTabsForSession: (sessionId) => {
    set((state) => {
      const closed = state.tabs.filter((t) => t.sessionId === sessionId);
      if (closed.length === 0) return state;
      cleanupClosedTabSideEffects(closed);
      const closedSet = new Set(closed.map((t) => t.id));
      const remaining = state.tabs.filter((t) => !closedSet.has(t.id));
      const nextSql = { ...state.sqlByTab };
      for (const id of closedSet) delete nextSql[id];
      return {
        tabs: remaining,
        sqlByTab: nextSql,
        activeTabId:
          state.activeTabId && closedSet.has(state.activeTabId)
            ? (remaining[0]?.id ?? null)
            : state.activeTabId,
        splitTabId:
          state.splitTabId && closedSet.has(state.splitTabId) ? null : state.splitTabId,
        lruTabIds: state.lruTabIds.filter((id) => !closedSet.has(id)),
      };
    });
  },

  closeTabsForConnection: (connectionId) => {
    set((state) => {
      const closed = state.tabs.filter((t) => t.connectionId === connectionId);
      if (closed.length === 0) return state;
      cleanupClosedTabSideEffects(closed);
      const closedSet = new Set(closed.map((t) => t.id));
      const remaining = state.tabs.filter((t) => !closedSet.has(t.id));
      const nextSql = { ...state.sqlByTab };
      for (const id of closedSet) delete nextSql[id];
      return {
        tabs: remaining,
        sqlByTab: nextSql,
        activeTabId:
          state.activeTabId && closedSet.has(state.activeTabId)
            ? (remaining[0]?.id ?? null)
            : state.activeTabId,
        splitTabId:
          state.splitTabId && closedSet.has(state.splitTabId) ? null : state.splitTabId,
        lruTabIds: state.lruTabIds.filter((id) => !closedSet.has(id)),
      };
    });
  },

  closeTabsForTable: (sessionId, schema, table) => {
    set((state) => {
      const closed = state.tabs.filter(
        (t) =>
          t.sessionId === sessionId &&
          (t.kind === "table" || t.kind === "structure" || t.kind === "mongo") &&
          (t.schema ?? null) === (schema ?? null) &&
          t.table === table,
      );
      if (closed.length === 0) return state;
      cleanupClosedTabSideEffects(closed);
      const closedSet = new Set(closed.map((t) => t.id));
      const remaining = state.tabs.filter((t) => !closedSet.has(t.id));
      return {
        tabs: remaining,
        activeTabId:
          state.activeTabId && closedSet.has(state.activeTabId)
            ? (remaining[0]?.id ?? null)
            : state.activeTabId,
        splitTabId:
          state.splitTabId && closedSet.has(state.splitTabId) ? null : state.splitTabId,
        lruTabIds: state.lruTabIds.filter((id) => !closedSet.has(id)),
      };
    });
  },

  closeAllTabs: () => {
    let result: BatchCloseResult = { closedIds: [], skippedDirtyCount: 0 };
    set((state) => {
      const batch = applyBatchClose(state, state.tabs, null);
      result = batch.result;
      return batch.nextState;
    });
    return result;
  },

  reopenLastClosedTab: () => {
    const state = get();
    if (state.closedTabs.length === 0) return;
    const [last, ...rest] = state.closedTabs;
    const existing = state.tabs.find((t) => t.id === last.id);
    if (existing) {
      set({
        closedTabs: rest,
        activeTabId: existing.id,
        lruTabIds: touchLru(state.lruTabIds, existing.id),
      });
      return;
    }
    // Check if the closed tab's session is still alive; if not, remap to an active session
    // of the same connectionId (P0-07).
    const activeSessions = getActiveSessionsMap();
    let targetSessionId = last.sessionId;
    if (activeSessions && !activeSessions[targetSessionId]) {
      const replacement = Object.values(activeSessions).find(
        (s) => s.connectionId === last.connectionId,
      );
      if (!replacement) {
        set({ closedTabs: rest });
        notifyDisconnectedReopen?.(last.title);
        return;
      }
      targetSessionId = replacement.sessionId;
    }
    const restored: WorkspaceTab = {
      ...last,
      sessionId: targetSessionId,
      dirty: false,
      isPreview: false,
      pinned: false,
    };
    set({
      closedTabs: rest,
      tabs: [...state.tabs, restored],
      sqlByTab:
        restored.sql !== undefined
          ? { ...state.sqlByTab, [restored.id]: restored.sql }
          : state.sqlByTab,
      activeTabId: restored.id,
      lruTabIds: touchLru(state.lruTabIds, restored.id),
    });
  },

  pinTab: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, isPreview: false } : t)),
    })),

  togglePinTab: (tabId) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return state;
      const target = state.tabs[idx];
      const nextPinned = !target.pinned;
      const updated: WorkspaceTab = {
        ...target,
        pinned: nextPinned,
        isPreview: nextPinned ? false : target.isPreview,
      };
      const remaining = state.tabs.filter((t) => t.id !== tabId);
      const pinnedList = remaining.filter((t) => Boolean(t.pinned));
      const unpinnedList = remaining.filter((t) => !t.pinned);
      const nextTabs = [...pinnedList, updated, ...unpinnedList];
      return { tabs: nextTabs };
    }),

  reorderTabs: (fromId, toId) =>
    set((state) => {
      if (fromId === toId) return state;
      const fromIdx = state.tabs.findIndex((t) => t.id === fromId);
      const toIdx = state.tabs.findIndex((t) => t.id === toId);
      if (fromIdx === -1 || toIdx === -1) return state;
      const fromTab = state.tabs[fromIdx];
      const toTab = state.tabs[toIdx];
      // Keep pinned tabs strictly in the pinned zone and unpinned tabs in the unpinned zone
      if (Boolean(fromTab.pinned) !== Boolean(toTab.pinned)) return state;
      const nextTabs = [...state.tabs];
      const [moved] = nextTabs.splice(fromIdx, 1);
      nextTabs.splice(toIdx, 0, moved);
      return { tabs: nextTabs };
    }),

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

  markTabSaved: (tabId) => {
    const pendingTimer = draftTimers.get(tabId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      draftTimers.delete(tabId);
    }
    void api.deleteWorkspaceDraft(tabId).catch(() => undefined);
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, dirty: false } : t)),
    }));
  },

  updateTabMeta: (tabId, patch) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
    })),

  updateTabSql: (tabId, sql) => {
    set((state) => {
      const cur = state.tabs.find((t) => t.id === tabId);
      if (!cur) return state;
      const sqlByTab =
        state.sqlByTab[tabId] === sql ? state.sqlByTab : { ...state.sqlByTab, [tabId]: sql };
      // Only rebuild `tabs` when dirty/preview flags actually flip (first edit), not per keystroke
      if (cur.dirty && !cur.isPreview) return { sqlByTab };
      return {
        sqlByTab,
        tabs: state.tabs.map((t) =>
          t.id === tabId ? { ...t, dirty: true, isPreview: false } : t,
        ),
      };
    });
    const tab = get().tabs.find((t) => t.id === tabId);
    if (tab && tab.kind === "query") {
      scheduleDraftSave(tab, sql);
    }
  },

  renameTableTabs: (sessionId, schema, oldTable, newTable) =>
    set((state) => ({
      tabs: state.tabs.map((t) => {
        if (
          t.sessionId !== sessionId ||
          (t.schema ?? null) !== (schema ?? null) ||
          t.table !== oldTable
        ) {
          return t;
        }
        if (t.kind === "table") {
          return {
            ...t,
            table: newTable,
            title: schema ? `${schema}.${newTable}` : newTable,
          };
        }
        if (t.kind === "structure") {
          return {
            ...t,
            table: newTable,
            title: `${newTable} (Structure)`,
          };
        }
        return t;
      }),
    })),

  restoreDrafts: async (sessionId, connectionId) => {
    // 1. Restore persisted non-query tabs (table / structure / diagram / monitor / mongo)
    if (typeof window !== "undefined") {
      try {
        const byConn = readPersistedTabsMap();
        const saved = byConn[connectionId] ?? [];
        for (const snap of saved) {
          if (snap.kind === "query") continue;
          const exists = get().tabs.some(
            (t) =>
              t.connectionId === connectionId &&
              t.kind === snap.kind &&
              (t.schema ?? null) === (snap.schema ?? null) &&
              (t.table ?? null) === (snap.table ?? null),
          );
          if (!exists) {
            get().openTab({
              kind: snap.kind,
              title: snap.title,
              sessionId,
              connectionId,
              database: snap.database ?? null,
              schema: snap.schema ?? null,
              table: snap.table ?? null,
              pinned: snap.pinned,
            });
          }
        }
      } catch {
        // ignore corrupted snapshot
      }
    }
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

const WORKSPACE_TABS_KEY = "plc-db-gui:workspace-tabs";
const MAX_PERSISTED_CONNECTIONS = 50;

interface PersistedTabSnapshot {
  kind: WorkspaceTabKind;
  title: string;
  connectionId: string;
  database?: string | null;
  schema?: string | null;
  table?: string | null;
  pinned?: boolean;
}

type PersistedTabsByConnection = Record<string, PersistedTabSnapshot[]>;

let activeSessionsProvider:
  | (() => Record<string, { sessionId: string; connectionId: string }>)
  | null = null;
let notifyDisconnectedReopen: ((title: string) => void) | null = null;

/** Registers a lookup for active sessions (avoids circular store imports, P0-07). */
export function registerWorkspaceSessionLookup(
  getSessions: () => Record<string, { sessionId: string; connectionId: string }>,
  onDisconnectedReopen?: (title: string) => void,
) {
  activeSessionsProvider = getSessions;
  notifyDisconnectedReopen = onDisconnectedReopen ?? null;
}

function getActiveSessionsMap() {
  return activeSessionsProvider ? activeSessionsProvider() : null;
}

function readPersistedTabsMap(): PersistedTabsByConnection {
  if (typeof window === "undefined") return {};
  const raw = window.localStorage.getItem(WORKSPACE_TABS_KEY);
  if (!raw) return {};
  const parsed = JSON.parse(raw) as PersistedTabsByConnection | PersistedTabSnapshot[];
  // Migrate legacy flat array format transparently
  if (Array.isArray(parsed)) {
    const grouped: PersistedTabsByConnection = {};
    for (const snap of parsed) {
      if (!snap.connectionId) continue;
      (grouped[snap.connectionId] ??= []).push(snap);
    }
    return grouped;
  }
  return parsed && typeof parsed === "object" ? parsed : {};
}

let tabPersistTimer: ReturnType<typeof setTimeout> | null = null;
useWorkspaceStore.subscribe((state, prev) => {
  if (typeof window === "undefined") return;
  if (state.tabs === prev.tabs) return;
  if (tabPersistTimer) clearTimeout(tabPersistTimer);
  tabPersistTimer = setTimeout(() => {
    try {
      const existing = readPersistedTabsMap();
      const activeSessions = getActiveSessionsMap();
      const activeConnIds = new Set<string>(
        activeSessions ? Object.values(activeSessions).map((s) => s.connectionId) : [],
      );
      // Group current open non-query tabs by connectionId
      const currentByConn: PersistedTabsByConnection = {};
      for (const t of state.tabs) {
        if (t.isPreview || t.kind === "query") continue;
        activeConnIds.add(t.connectionId);
        const list = (currentByConn[t.connectionId] ??= []);
        if (list.length < 30) {
          list.push({
            kind: t.kind,
            title: t.title,
            connectionId: t.connectionId,
            database: t.database ?? null,
            schema: t.schema ?? null,
            table: t.table ?? null,
            pinned: t.pinned,
          });
        }
      }
      // Only overwrite keys for currently active connections; preserve all other connections!
      for (const connId of activeConnIds) {
        const nextList = currentByConn[connId];
        if (nextList && nextList.length > 0) {
          delete existing[connId]; // move to end for LRU cap
          existing[connId] = nextList;
        } else if (activeSessions) {
          // Connection is connected and user closed all its tabs -> clear its snapshot
          delete existing[connId];
        }
      }
      const keys = Object.keys(existing);
      if (keys.length > MAX_PERSISTED_CONNECTIONS) {
        for (const oldKey of keys.slice(0, keys.length - MAX_PERSISTED_CONNECTIONS)) {
          delete existing[oldKey];
        }
      }
      window.localStorage.setItem(WORKSPACE_TABS_KEY, JSON.stringify(existing));
    } catch {
      // ignore quota errors
    }
  }, 500);
});
