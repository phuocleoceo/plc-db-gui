import { create } from "zustand";
import type {
  DbValue,
  RowDelete,
  RowIdentityMode,
  RowInsert,
  RowUpdate,
  TableChangeSet,
} from "../lib/bindings";

/**
 * An existing grid row as the changeset sees it (UPGRADE-2 U2-07).
 *
 * `rowKey` only identifies the row in the UI (store key, highlight, undo); the
 * database row is located by `matchValues` (+ `rowLocator`), so two identical
 * rows of a table without a primary key never share a store entry.
 */
export interface RowRef {
  /**
   * - `primaryKey` / `uniqueKey`: serialized key values
   * - `hiddenRowId`: `rid:<row id>`
   * - `allColumns` / `virtualKey`: `row:<index in page>` (pages never change
   *   while edits are pending: paging / sorting / filtering asks to discard first)
   */
  rowKey: string;
  /** Key column values, or the row's original values (no-key modes). */
  matchValues: Record<string, DbValue>;
  /** Physical row id (`hiddenRowId` mode). */
  rowLocator?: DbValue | null;
}

export interface RowIdentityInfo {
  mode: RowIdentityMode;
  /** Key columns for `primaryKey` / `uniqueKey` / `virtualKey`. */
  columns: string[];
  /** Column name → declared type (sent once per changeset). */
  columnTypes: Record<string, string>;
}

interface ChangesetSnapshot {
  updatesByRow: Record<string, RowUpdate>;
  deletesByRow: Record<string, RowDelete>;
  inserts: RowInsert[];
}

interface TabChangesetBucket {
  schema: string | null;
  table: string;
  identityMode: RowIdentityMode;
  identityColumns: string[];
  columnTypes: Record<string, string>;
  /** Keyed by `RowRef.rowKey` — O(1) lookup */
  updatesByRow: Record<string, RowUpdate>;
  deletesByRow: Record<string, RowDelete>;
  inserts: RowInsert[];
  /** Bounded undo stack for Mod+Z in DataGrid (U-26) */
  undoStack: ChangesetSnapshot[];
}

const MAX_UNDO_DEPTH = 40;

function pushUndo(bucket: TabChangesetBucket): ChangesetSnapshot[] {
  const snap: ChangesetSnapshot = {
    updatesByRow: bucket.updatesByRow,
    deletesByRow: bucket.deletesByRow,
    inserts: bucket.inserts,
  };
  const next = [...bucket.undoStack, snap];
  return next.length > MAX_UNDO_DEPTH ? next.slice(next.length - MAX_UNDO_DEPTH) : next;
}

interface ChangesetStoreState {
  byTab: Record<string, TabChangesetBucket>;

  initTab: (tabId: string, schema: string | null, table: string, identity: RowIdentityInfo) => void;
  recordCellEdit: (tabId: string, row: RowRef, column: string, newValue: DbValue) => void;
  toggleDeleteRow: (tabId: string, row: RowRef) => void;
  revertRow: (tabId: string, row: RowRef) => void;
  /** "Apply to all N matching rows": the statement of this row must affect exactly `expected` rows. */
  setExpectedRows: (tabId: string, rowKey: string, expected: number) => void;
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

  initTab: (tabId, schema, table, identity) =>
    set((state) => {
      const identityFields = {
        identityMode: identity.mode,
        identityColumns: identity.columns,
        columnTypes: identity.columnTypes,
      };
      const existing = state.byTab[tabId];
      if (existing) {
        return {
          byTab: {
            ...state.byTab,
            [tabId]: { ...existing, schema, table, ...identityFields },
          },
        };
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            schema,
            table,
            ...identityFields,
            updatesByRow: {},
            deletesByRow: {},
            inserts: [],
            undoStack: [],
          },
        },
      };
    }),

  recordCellEdit: (tabId, row, column, newValue) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const existing = bucket.updatesByRow[row.rowKey];
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            updatesByRow: {
              ...bucket.updatesByRow,
              [row.rowKey]: {
                // Match values are captured at the row's FIRST edit (original values).
                primaryKey: existing?.primaryKey ?? row.matchValues,
                changes: { ...(existing?.changes ?? {}), [column]: newValue },
                rowKey: row.rowKey,
                rowLocator: existing?.rowLocator ?? row.rowLocator ?? null,
                expectedRows: existing?.expectedRows ?? null,
              },
            },
          },
        },
      };
    }),

  toggleDeleteRow: (tabId, row) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const nextDeletes = { ...bucket.deletesByRow };
      if (nextDeletes[row.rowKey]) {
        delete nextDeletes[row.rowKey];
      } else {
        const pendingUpdate = bucket.updatesByRow[row.rowKey];
        nextDeletes[row.rowKey] = {
          primaryKey: pendingUpdate?.primaryKey ?? row.matchValues,
          rowKey: row.rowKey,
          rowLocator: pendingUpdate?.rowLocator ?? row.rowLocator ?? null,
          expectedRows: null,
        };
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...bucket, undoStack: pushUndo(bucket), deletesByRow: nextDeletes },
        },
      };
    }),

  revertRow: (tabId, row) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const key = row.rowKey;
      if (!bucket.updatesByRow[key] && !bucket.deletesByRow[key]) return state;
      const nextUpdates = { ...bucket.updatesByRow };
      const nextDeletes = { ...bucket.deletesByRow };
      delete nextUpdates[key];
      delete nextDeletes[key];
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            undoStack: pushUndo(bucket),
            updatesByRow: nextUpdates,
            deletesByRow: nextDeletes,
          },
        },
      };
    }),

  setExpectedRows: (tabId, rowKey, expected) =>
    set((state) => {
      const bucket = state.byTab[tabId];
      if (!bucket) return state;
      const update = bucket.updatesByRow[rowKey];
      const del = bucket.deletesByRow[rowKey];
      if (!update && !del) return state;
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...bucket,
            updatesByRow: update
              ? { ...bucket.updatesByRow, [rowKey]: { ...update, expectedRows: expected } }
              : bucket.updatesByRow,
            deletesByRow: del
              ? { ...bucket.deletesByRow, [rowKey]: { ...del, expectedRows: expected } }
              : bucket.deletesByRow,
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
          updatesByRow: prev.updatesByRow,
          deletesByRow: prev.deletesByRow,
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
            updatesByRow: {},
            deletesByRow: {},
            inserts: [],
            undoStack: [],
          },
        },
      };
    }),

  toTableChangeSet: (tabId) => {
    const bucket = get().byTab[tabId];
    if (!bucket) return null;
    // A row that is both edited and deleted is only deleted: its UPDATE would
    // match 0 rows after the DELETE and roll the whole batch back.
    const updates = Object.entries(bucket.updatesByRow)
      .filter(([key]) => !bucket.deletesByRow[key])
      .map(([, update]) => update);
    return {
      schema: bucket.schema,
      table: bucket.table,
      primaryKeyColumns: bucket.identityColumns,
      identityMode: bucket.identityMode,
      columnTypes: bucket.columnTypes,
      inserts: bucket.inserts,
      updates,
      deletes: Object.values(bucket.deletesByRow),
    };
  },

  getChangeCounts: (tabId) => {
    const bucket = get().byTab[tabId];
    if (!bucket) return { inserts: 0, updates: 0, deletes: 0 };
    return {
      inserts: bucket.inserts.length,
      updates: Object.keys(bucket.updatesByRow).length,
      deletes: Object.keys(bucket.deletesByRow).length,
    };
  },
}));
