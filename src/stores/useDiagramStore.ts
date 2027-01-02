import { create } from "zustand";
import { buildDiagramModel, makeTableId } from "../diagram/adapter";
import { autoLayout, buildNodes, placeNewTables } from "../diagram/layout";
import type { ColumnFilterMode, Point, Positions } from "../diagram/types";
import { api, type TableRef, type TableStructure } from "../lib/bindings";
import { errorText } from "../lib/format";
import { useUiStore } from "./useUiStore";
import { useWorkspaceStore } from "./useWorkspaceStore";

export interface DiagramDisplayOptions {
  showTypes: boolean;
  showComments: boolean;
  showEdgeLabels: boolean;
  columnFilter: ColumnFilterMode;
}

export interface DiagramTabState {
  tableOrder: string[];
  structures: Record<string, TableStructure>;
  loadingIds: Record<string, boolean>;
  manualPositions: Positions;
  selectedId: string | null;
  options: DiagramDisplayOptions;
  /** Incremented to trigger a fit-to-view in the mounted canvas. */
  fitVersion: number;
}

export interface AddRelatedResult {
  added: number;
  totalRelated: number;
}

export interface SavedDiagramRecord {
  id: string;
  connectionId: string;
  name: string;
  savedAt: string;
  tables: TableRef[];
  manualPositions: Positions;
  options: DiagramDisplayOptions;
}

const LEGACY_SAVED_DIAGRAMS_KEY = "plc-db-gui:saved-diagrams";

interface SavedDiagramPayload {
  tables: TableRef[];
  manualPositions: Positions;
  options: DiagramDisplayOptions;
}

function parseSavedDiagramData(row: {
  id: string;
  connectionId: string;
  name: string;
  savedAt: string;
  payloadJson: string;
}): SavedDiagramRecord | null {
  try {
    const payload = JSON.parse(row.payloadJson) as Partial<SavedDiagramPayload>;
    return {
      id: row.id,
      connectionId: row.connectionId,
      name: row.name,
      savedAt: row.savedAt,
      tables: Array.isArray(payload.tables) ? payload.tables : [],
      manualPositions: payload.manualPositions ?? {},
      options: { ...DEFAULT_OPTIONS, ...(payload.options ?? {}) },
    };
  } catch {
    return null;
  }
}

const DEFAULT_OPTIONS: DiagramDisplayOptions = {
  showTypes: true,
  showComments: true,
  showEdgeLabels: false,
  columnFilter: "all",
};

function createEmptyTabState(): DiagramTabState {
  return {
    tableOrder: [],
    structures: {},
    loadingIds: {},
    manualPositions: {},
    selectedId: null,
    options: { ...DEFAULT_OPTIONS },
    fitVersion: 0,
  };
}

/** Runs async tasks with bounded concurrency so large table batches don't flood the driver. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface DiagramStoreState {
  byTab: Record<string, DiagramTabState>;
  savedDiagrams: SavedDiagramRecord[];

  ensureTab: (tabId: string) => void;
  addTables: (
    tabId: string,
    sessionId: string,
    tables: TableRef[],
    dropPoint?: Point | null,
  ) => Promise<number>;
  addRelatedTables: (
    tabId: string,
    sessionId: string,
    tableId: string,
    direction: "parents" | "children" | "both",
  ) => Promise<AddRelatedResult>;
  refreshTables: (tabId: string, sessionId: string, tableIds?: string[]) => Promise<void>;
  removeTable: (tabId: string, tableId: string) => void;
  moveTable: (tabId: string, tableId: string, point: Point) => void;
  selectTable: (tabId: string, tableId: string | null) => void;
  resetLayout: (tabId: string) => void;
  setOptions: (tabId: string, partial: Partial<DiagramDisplayOptions>) => void;
  loadSavedDiagrams: () => Promise<void>;
  saveDiagram: (tabId: string, connectionId: string, name: string) => SavedDiagramRecord | null;
  loadSavedDiagram: (tabId: string, sessionId: string, savedId: string) => Promise<void>;
  deleteSavedDiagram: (savedId: string) => void;
  discardTab: (tabId: string) => void;
}

export const useDiagramStore = create<DiagramStoreState>((set, get) => ({
  byTab: {},
  savedDiagrams: [],

  ensureTab: (tabId) => {
    if (get().byTab[tabId]) return;
    set((state) => ({
      byTab: {
        ...state.byTab,
        [tabId]: createEmptyTabState(),
      },
    }));
  },

  addTables: async (tabId, sessionId, tables, dropPoint = null) => {
    if (tables.length === 0) return 0;
    get().ensureTab(tabId);

    // Deduplicate input and skip tables already loaded or currently loading.
    const cur = get().byTab[tabId] ?? createEmptyTabState();
    const pendingRefs: { ref: TableRef; key: string }[] = [];
    const seenKeys = new Set<string>();
    for (const ref of tables) {
      const key = makeTableId(ref.schema ?? null, ref.name);
      if (seenKeys.has(key) || cur.structures[key] || cur.loadingIds[key]) continue;
      seenKeys.add(key);
      pendingRefs.push({ ref, key });
    }
    if (pendingRefs.length === 0) return 0;

    set((state) => {
      const prev = state.byTab[tabId] ?? createEmptyTabState();
      const nextLoading = { ...prev.loadingIds };
      for (const { key } of pendingRefs) nextLoading[key] = true;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...prev, loadingIds: nextLoading },
        },
      };
    });

    const loaded = await mapWithConcurrency(pendingRefs, 6, async ({ ref, key }) => {
      try {
        const structure = await api.getTableStructure(sessionId, ref.schema ?? null, ref.name);
        return { key, structure, error: null as string | null };
      } catch (err) {
        return { key, structure: null as TableStructure | null, error: errorText(err) };
      }
    });

    const failures = loaded.filter((item) => item.error !== null);
    if (failures.length > 0) {
      useUiStore.getState().pushToast({
        kind: "error",
        title:
          failures.length === 1
            ? "Failed to load table for diagram"
            : `Failed to load ${failures.length} tables`,
        detail: failures[0].error ?? undefined,
      });
    }

    const successes = loaded.filter(
      (item): item is { key: string; structure: TableStructure; error: null } =>
        item.structure !== null,
    );

    let addedCount = 0;

    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;

      const nextLoading = { ...prev.loadingIds };
      for (const { key } of pendingRefs) delete nextLoading[key];

      if (successes.length === 0) {
        return {
          byTab: {
            ...state.byTab,
            [tabId]: { ...prev, loadingIds: nextLoading },
          },
        };
      }

      const prevStructuresList = prev.tableOrder
        .map((id) => prev.structures[id])
        .filter((s): s is TableStructure => Boolean(s));
      const hadExisting = prevStructuresList.length > 0;

      const nextStructures = { ...prev.structures };
      const nextOrder = [...prev.tableOrder];
      const newlyAddedIds: string[] = [];

      for (const { structure } of successes) {
        const canonicalId = makeTableId(structure.schema ?? null, structure.name);
        if (!nextStructures[canonicalId]) {
          nextOrder.push(canonicalId);
          newlyAddedIds.push(canonicalId);
        }
        nextStructures[canonicalId] = structure;
      }

      addedCount = newlyAddedIds.length;
      if (addedCount === 0) {
        return {
          byTab: {
            ...state.byTab,
            [tabId]: { ...prev, structures: nextStructures, loadingIds: nextLoading },
          },
        };
      }

      let nextPositions: Positions = { ...prev.manualPositions };
      let nextFitVersion = prev.fitVersion;

      if (!hadExisting && !dropPoint) {
        // First batch on a brand-new diagram: let autoLayout arrange everything and fit view.
        nextFitVersion += 1;
      } else {
        // Freeze existing node coordinates and place only the newly added tables without overlap.
        const prevModel = buildDiagramModel(prevStructuresList, prev.options.columnFilter);
        const prevAuto = autoLayout(prevModel);
        const frozenPositions: Positions = {};
        for (const t of prevModel.tables) {
          frozenPositions[t.id] = prev.manualPositions[t.id] ?? prevAuto[t.id] ?? { x: 0, y: 0 };
        }
        const existingNodes = buildNodes(prevModel, frozenPositions);

        const fullStructuresList = nextOrder
          .map((id) => nextStructures[id])
          .filter((s): s is TableStructure => Boolean(s));
        const fullModel = buildDiagramModel(fullStructuresList, prev.options.columnFilter);
        const newIdSet = new Set(newlyAddedIds);
        const newDiagramTables = fullModel.tables.filter((t) => newIdSet.has(t.id));

        const placed = placeNewTables(
          existingNodes,
          newDiagramTables,
          fullModel.relations,
          dropPoint,
        );
        nextPositions = { ...frozenPositions, ...placed };
      }

      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            tableOrder: nextOrder,
            structures: nextStructures,
            loadingIds: nextLoading,
            manualPositions: nextPositions,
            fitVersion: nextFitVersion,
          },
        },
      };
    });

    return addedCount;
  },

  addRelatedTables: async (tabId, sessionId, tableId, direction) => {
    const cur = get().byTab[tabId];
    const source = cur?.structures[tableId];
    if (!cur || !source) return { added: 0, totalRelated: 0 };

    const candidates: TableRef[] = [];
    const seen = new Set<string>([tableId]);
    const pushRef = (schema: string | null | undefined, name: string) => {
      if (!name) return;
      const id = makeTableId(schema ?? null, name);
      if (seen.has(id)) return;
      seen.add(id);
      candidates.push({ schema: schema ?? null, name });
    };

    if (direction === "parents" || direction === "both") {
      for (const fk of source.foreignKeys ?? []) {
        pushRef(fk.refSchema ?? source.schema ?? null, fk.refTable);
      }
    }

    if (direction === "children" || direction === "both") {
      try {
        const refs = await api.listReferencingTables(
          sessionId,
          source.schema ?? null,
          source.name,
        );
        for (const r of refs) {
          pushRef(r.schema ?? source.schema ?? null, r.name);
        }
      } catch (err) {
        useUiStore.getState().pushToast({
          kind: "warning",
          title: "Could not inspect referencing tables",
          detail: errorText(err),
        });
      }
    }

    if (candidates.length === 0) {
      return { added: 0, totalRelated: 0 };
    }

    const added = await get().addTables(tabId, sessionId, candidates);
    return { added, totalRelated: candidates.length };
  },

  refreshTables: async (tabId, sessionId, tableIds) => {
    const cur = get().byTab[tabId];
    if (!cur) return;

    const targetIds = tableIds ?? cur.tableOrder;
    const refs = targetIds
      .map((id) => cur.structures[id])
      .filter((s): s is TableStructure => Boolean(s))
      .map((s) => ({ id: makeTableId(s.schema ?? null, s.name), schema: s.schema ?? null, name: s.name }));

    if (refs.length === 0) return;

    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      const nextLoading = { ...prev.loadingIds };
      for (const r of refs) nextLoading[r.id] = true;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...prev, loadingIds: nextLoading },
        },
      };
    });

    const refreshed = await mapWithConcurrency(refs, 6, async (r) => {
      try {
        const structure = await api.getTableStructure(sessionId, r.schema, r.name);
        return { id: r.id, structure, error: null as string | null };
      } catch (err) {
        return { id: r.id, structure: null as TableStructure | null, error: errorText(err) };
      }
    });

    const failed = refreshed.filter((r) => r.error !== null);
    if (failed.length > 0) {
      useUiStore.getState().pushToast({
        kind: "warning",
        title: `Failed to refresh ${failed.length} table(s)`,
        detail: failed[0].error ?? undefined,
      });
    }

    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      const nextLoading = { ...prev.loadingIds };
      const nextStructures = { ...prev.structures };
      for (const item of refreshed) {
        delete nextLoading[item.id];
        if (item.structure) {
          nextStructures[item.id] = item.structure;
        }
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            structures: nextStructures,
            loadingIds: nextLoading,
          },
        },
      };
    });
  },

  removeTable: (tabId, tableId) => {
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      const nextStructures = { ...prev.structures };
      delete nextStructures[tableId];
      const nextPositions = { ...prev.manualPositions };
      delete nextPositions[tableId];
      const nextLoading = { ...prev.loadingIds };
      delete nextLoading[tableId];
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            tableOrder: prev.tableOrder.filter((id) => id !== tableId),
            structures: nextStructures,
            manualPositions: nextPositions,
            loadingIds: nextLoading,
            selectedId: prev.selectedId === tableId ? null : prev.selectedId,
          },
        },
      };
    });
  },

  moveTable: (tabId, tableId, point) => {
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            manualPositions: {
              ...prev.manualPositions,
              [tableId]: point,
            },
          },
        },
      };
    });
  },

  selectTable: (tabId, tableId) => {
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev || prev.selectedId === tableId) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...prev, selectedId: tableId },
        },
      };
    });
  },

  resetLayout: (tabId) => {
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            manualPositions: {},
            selectedId: null,
            fitVersion: prev.fitVersion + 1,
          },
        },
      };
    });
  },

  setOptions: (tabId, partial) => {
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            options: { ...prev.options, ...partial },
          },
        },
      };
    });
  },

  loadSavedDiagrams: async () => {
    try {
      // One-time migration from legacy localStorage into SQLite LocalStore
      if (typeof window !== "undefined") {
        const legacyRaw = window.localStorage.getItem(LEGACY_SAVED_DIAGRAMS_KEY);
        if (legacyRaw) {
          try {
            const legacy = JSON.parse(legacyRaw) as SavedDiagramRecord[];
            if (Array.isArray(legacy)) {
              for (const rec of legacy) {
                await api
                  .saveDiagram({
                    id: rec.id,
                    connectionId: rec.connectionId,
                    name: rec.name,
                    savedAt: rec.savedAt || new Date().toISOString(),
                    payloadJson: JSON.stringify({
                      tables: rec.tables ?? [],
                      manualPositions: rec.manualPositions ?? {},
                      options: rec.options ?? DEFAULT_OPTIONS,
                    }),
                  })
                  .catch(() => undefined);
              }
            }
          } catch {
            // ignore malformed legacy data
          }
          window.localStorage.removeItem(LEGACY_SAVED_DIAGRAMS_KEY);
        }
      }

      const rows = await api.listSavedDiagrams(null);
      const parsed = rows
        .map(parseSavedDiagramData)
        .filter((d): d is SavedDiagramRecord => Boolean(d));
      set({ savedDiagrams: parsed });
    } catch {
      // leave empty when running outside Tauri runtime
    }
  },

  saveDiagram: (tabId, connectionId, name) => {
    const cur = get().byTab[tabId];
    if (!cur || cur.tableOrder.length === 0) return null;
    const tables: TableRef[] = cur.tableOrder
      .map((id) => cur.structures[id])
      .filter((s): s is TableStructure => Boolean(s))
      .map((s) => ({ schema: s.schema ?? null, name: s.name }));
    const trimmed = name.trim() || "Untitled Diagram";
    const existing = get().savedDiagrams.find(
      (d) => d.connectionId === connectionId && d.name.toLowerCase() === trimmed.toLowerCase(),
    );
    const record: SavedDiagramRecord = {
      id: existing?.id ?? `diag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      connectionId,
      name: trimmed,
      savedAt: new Date().toISOString(),
      tables,
      manualPositions: { ...cur.manualPositions },
      options: { ...cur.options },
    };
    const nextList = [record, ...get().savedDiagrams.filter((d) => d.id !== record.id)];
    set({ savedDiagrams: nextList });
    void api
      .saveDiagram({
        id: record.id,
        connectionId: record.connectionId,
        name: record.name,
        savedAt: record.savedAt,
        payloadJson: JSON.stringify({
          tables: record.tables,
          manualPositions: record.manualPositions,
          options: record.options,
        }),
      })
      .catch(() => undefined);
    return record;
  },

  loadSavedDiagram: async (tabId, sessionId, savedId) => {
    const record = get().savedDiagrams.find((d) => d.id === savedId);
    if (!record) return;
    set((state) => ({
      byTab: {
        ...state.byTab,
        [tabId]: {
          ...createEmptyTabState(),
          options: { ...record.options },
        },
      },
    }));
    await get().addTables(tabId, sessionId, record.tables, null);
    set((state) => {
      const prev = state.byTab[tabId];
      if (!prev) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...prev,
            manualPositions: { ...record.manualPositions },
            options: { ...record.options },
            fitVersion: prev.fitVersion + 1,
          },
        },
      };
    });
  },

  deleteSavedDiagram: (savedId) => {
    const nextList = get().savedDiagrams.filter((d) => d.id !== savedId);
    set({ savedDiagrams: nextList });
    void api.deleteSavedDiagram(savedId).catch(() => undefined);
  },

  discardTab: (tabId) => {
    set((state) => {
      if (!(tabId in state.byTab)) return state;
      const next = { ...state.byTab };
      delete next[tabId];
      return { byTab: next };
    });
  },
}));

// P1-07: Automatically clean up diagram state when tabs are closed.
useWorkspaceStore.subscribe((state, prev) => {
  if (state.tabs === prev.tabs) return;
  const openIds = new Set(state.tabs.map((t) => t.id));
  const byTab = useDiagramStore.getState().byTab;
  for (const tabId of Object.keys(byTab)) {
    if (!openIds.has(tabId)) {
      useDiagramStore.getState().discardTab(tabId);
    }
  }
});
