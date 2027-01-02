import type { ColumnMeta, DbValue, RowIdentityMode } from "../../lib/bindings";
import { serializePk, type RowRef } from "../../stores/useChangesetStore";

const NULL_VALUE: DbValue = { type: "null" };

export interface ComputedRowIdentity {
  rowKey: string;
  rowRef: RowRef;
}

/**
 * Shared row-identity computation used by both `DataGrid` and `RecordViewDrawer` (P0-06)
 * so changeset patches keyed by `rowKey` always match regardless of identity mode
 * (`primaryKey`, `uniqueKey`, `hiddenRowId`, `virtualKey`, `allColumns`).
 */
export function computeRowIdentity(params: {
  cells: DbValue[];
  columns: ColumnMeta[];
  mode: RowIdentityMode | undefined;
  keyColumns: string[];
  rowLocators?: DbValue[] | null;
  existingIdx: number;
}): ComputedRowIdentity | null {
  const { cells, columns, mode, keyColumns, rowLocators, existingIdx } = params;
  if (!mode || mode === "readOnly") return null;

  const colIndexByName = new Map<string, number>();
  columns.forEach((col, idx) => {
    if (!colIndexByName.has(col.name)) colIndexByName.set(col.name, idx);
  });

  const buildAllComparableValues = (): Record<string, DbValue> => {
    const values: Record<string, DbValue> = {};
    columns.forEach((col, idx) => {
      const val = cells[idx] ?? NULL_VALUE;
      if (val.type !== "truncated") values[col.name] = val;
    });
    return values;
  };

  const buildKeyValues = (): Record<string, DbValue> | null => {
    if (keyColumns.length === 0) return null;
    const values: Record<string, DbValue> = {};
    for (const colName of keyColumns) {
      const ci = colIndexByName.get(colName);
      if (ci === undefined) return null;
      values[colName] = cells[ci] ?? NULL_VALUE;
    }
    return values;
  };

  switch (mode) {
    case "primaryKey":
    case "uniqueKey": {
      const pk = buildKeyValues();
      if (!pk) return null;
      const rowKey = serializePk(pk);
      return {
        rowKey,
        rowRef: { rowKey, matchValues: pk, rowLocator: null },
      };
    }
    case "hiddenRowId": {
      const locator = rowLocators?.[existingIdx];
      if (!locator || locator.type === "null") return null;
      const rowKey = `rid:${"value" in locator ? String(locator.value) : ""}`;
      return {
        rowKey,
        rowRef: {
          rowKey,
          matchValues: buildAllComparableValues(),
          rowLocator: locator,
        },
      };
    }
    case "virtualKey": {
      const keyValues = buildKeyValues();
      if (!keyValues) return null;
      const rowKey = `row:${existingIdx}`;
      return {
        rowKey,
        rowRef: { rowKey, matchValues: keyValues, rowLocator: null },
      };
    }
    case "allColumns": {
      const rowKey = `row:${existingIdx}`;
      return {
        rowKey,
        rowRef: { rowKey, matchValues: buildAllComparableValues(), rowLocator: null },
      };
    }
    default:
      return null;
  }
}
