import { beforeEach, expect, it } from "vitest";
import type { DbValue } from "../lib/bindings";
import { useChangesetStore, type RowRef } from "./useChangesetStore";
import { useWorkspaceStore } from "./useWorkspaceStore";

const NULL: DbValue = { type: "null" };
const row = (key: string): RowRef => ({
  rowKey: key,
  matchValues: { id: { type: "int64", value: key } },
});
const store = () => useChangesetStore.getState();

beforeEach(() => {
  useChangesetStore.setState({ byTab: {} });
  store().initTab("tab", null, "t", { mode: "primaryKey", columns: ["id"], columnTypes: {} });
});

it("undoes a multi-cell edit in one step", () => {
  const newRow = store().addInsertedRow("tab", {});
  store().recordCellEdits("tab", [
    { row: row("1"), column: "a", value: NULL },
    { row: row("1"), column: "b", value: NULL },
    { row: row("2"), column: "a", value: NULL },
    { clientRowId: newRow, column: "a", value: NULL },
  ]);
  const changes = store().toTableChangeSet("tab");
  expect(changes?.updates.map((u) => Object.keys(u.changes))).toEqual([["a", "b"], ["a"]]);
  expect(changes?.inserts[0].values).toEqual({ a: NULL });

  store().undoLast("tab");
  expect(store().getChangeCounts("tab")).toEqual({ inserts: 1, updates: 0, deletes: 0 });
  expect(store().toTableChangeSet("tab")?.inserts[0].values).toEqual({});
});

it("forgets the edits of closed tabs", () => {
  store().recordCellEdit("tab", row("1"), "a", NULL);
  useWorkspaceStore.setState({ tabs: [] });
  expect(store().byTab).toEqual({});
});
