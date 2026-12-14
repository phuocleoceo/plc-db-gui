import { create } from "zustand";
import type { DbValue, RowDelete, RowInsert, RowUpdate, TableChangeSet } from "../lib/bindings";

interface ChangesetSnapshot {
  updatesByPk: Record<string, RowUpdate>;
  deletesByPk: Record<string, RowDelete>;
  inserts: RowInsert[];
}

interface TabChangesetBucket {
  schema: string | null;
  table: string;
  primaryKeyColumns: string[];
  /** Keyed by stable serialized PK JSON string — O(1) lookup */
  updatesByPk: Record<string, RowUpdate>;
  deletesByPk: Record<string, RowDelete>;
  inserts: RowInsert[];
  /** Bounded undo stack for Mod+Z in DataGrid (U-26) */
  undoStack: ChangesetSnapshot[];
}

const MAX_UNDO_DEPTH = 40;

function pushUndo(bucket: TabChangesetBucket): ChangesetSnapshot[] {
  const snap: ChangesetSnapshot = {
    updatesByPk: bucket.updatesByPk,
    deletesByPk: bucket.deletesByPk,
    inserts: bucket.inserts,
  };
  const next = [...bucket.undoStack, snap];
  return next.length > MAX_UNDO_DEPTH ? next.slice(next.length - MAX_UNDO_DEPTH) : next;
}

interface ChangesetStoreState {
  byTab: Record<string, TabChangesetBucket>;

  initTab: (
    tabId: string,
    schema: string | null,
    table: string,
    primaryKeyColumns: string[],
  ) => void;
  recordCellEdit: (
    tabId: string,
    primaryKey: Record<string, DbValue>,
    column: string,
    newValue: DbValue,
  ) => void;
  toggleDeleteRow: (tabId: string, primaryKey: Record<string, DbValue>) => void;
  revertRow: (tabId: string, primaryKey: Record<string, DbValue>) => void;
  addInsertedRow: (tabId: string, initialValues: Record<string, DbValue>) => string;
  updateInsertedRowCell: (
    tabId: string,
    clientRowId: string,
    column: string,
    value: DbValue,
  ) => void;
  removeInsertedRow: (tabId: string, clientRowId: string) => void;
  undoLast: (tabId: string) => boolean;
  discardTab: (tabId: string) => void;
  toTableChangeSet: (tabId: string) => TableChangeSet | null;
  getChangeCounts: (tabId: string) => { inserts: number; updates: number; deletes: number };
}

export function serializePk(pk: Record<string, DbValue>): string {
  const sortedKeys = Object.keys(pk).sort();
  return JSON.stringify(sortedKeys.map((k) => [k, pk[k]]));
}

export const useChangesetStore = create<ChangesetStoreState>((set, get) => ({
  byTab: {},

  initTab: (tabId, schema, table, primaryKeyColumns) =>
    set((state) => {
      if (state.byTab[tabId]) {
        return {
          byTab: {
            ...state.byTab,
            [tabId]: { ...state.byTab[tabId], schema, table, primaryKeyColumns },
          },
        };
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            schema,
            table,
            primaryKeyColumns,
            updatesByPk: {},
            deletesByPk: {},
            inserts: [],
            undoStack: [],
          },
        },
      };
    }),

  recordCellEdit: (tabId, primaryKey, column, newValue) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const pkKey = serializePk(primaryKey);
      const existing = bucket.updatesByPk[pkKey] ?? { primaryKey, changes: {} };
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            updatesByPk: {
              ...bucket.updatesByPk,
              [pkKey]: {
                primaryKey,
                changes: { ...existing.changes, [column]: newValue },
              },
            },
          },
        },
      };
    }),

  toggleDeleteRow: (tabId, primaryKey) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const pkKey = serializePk(primaryKey);
      const nextDeletes = { ...bucket.deletesByPk };
      if (nextDeletes[pkKey]) {
        delete nextDeletes[pkKey];
      } else {
        nextDeletes[pkKey] = { primaryKey };
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...bucket, undoStack: pushUndo(bucket), deletesByPk: nextDeletes },
        },
      };
    }),

  revertRow: (tabId, primaryKey) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const pkKey = serializePk(primaryKey);
      if (!bucket.updatesByPk[pkKey] && !bucket.deletesByPk[pkKey]) return state;
      const nextUpdates = { ...bucket.updatesByPk };
      const nextDeletes = { ...bucket.deletesByPk };
      delete nextUpdates[pkKey];
      delete nextDeletes[pkKey];
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            updatesByPk: nextUpdates,
            deletesByPk: nextDeletes,
          },
        },
      };
    }),

  addInsertedRow: (tabId, initialValues) => {
    const clientRowId = `new-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            inserts: [...bucket.inserts, { clientRowId, values: initialValues }],
          },
        },
      };
    });
    return clientRowId;
  },

  updateInsertedRowCell: (tabId, clientRowId, column, value) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            inserts: bucket.inserts.map((r) =>
              r.clientRowId === clientRowId
                ? { ...r, values: { ...r.values, [column]: value } }
                : r,
            ),
          },
        },
      };
    }),

  removeInsertedRow: (tabId, clientRowId) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            inserts: bucket.inserts.filter((r) => r.clientRowId !== clientRowId),
          },
        },
      };
    }),

  undoLast: (tabId) => {
    const bucket = get().byTab[tabId];
    if (!bucket || bucket.undoStack.length === 0) return false;
    const prev = bucket.undoStack[bucket.undoStack.length - 1];
    set((state) => ({
      byTab: {
        ...state.byTab,
        [tabId]: {
          ...bucket,
          updatesByPk: prev.updatesByPk,
          deletesByPk: prev.deletesByPk,
          inserts: prev.inserts,
          undoStack: bucket.undoStack.slice(0, -1),
        },
      },
    }));
    return true;
  },

  discardTab: (tabId) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            updatesByPk: {},
            deletesByPk: {},
            inserts: [],
            undoStack: [],
          },
        },
      };
    }),

  toTableChangeSet: (tabId) => {
    const bucket = get().byTab[tabId];
    if (!bucket) return null;
    return {
      schema: bucket.schema,
      table: bucket.table,
      primaryKeyColumns: bucket.primaryKeyColumns,
      inserts: bucket.inserts,
      updates: Object.values(bucket.updatesByPk),
      deletes: Object.values(bucket.deletesByPk),
    };
  },

  getChangeCounts: (tabId) => {
    const bucket = get().byTab[tabId];
    if (!bucket) return { inserts: 0, updates: 0, deletes: 0 };
    return {
      inserts: bucket.inserts.length,
      updates: Object.keys(bucket.updatesByPk).length,
      deletes: Object.keys(bucket.deletesByPk).length,
    };
  },
}));
