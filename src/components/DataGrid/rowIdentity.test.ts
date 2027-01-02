import { describe, expect, it } from "vitest";
import type { ColumnMeta, DbValue } from "../../lib/bindings";
import { computeRowIdentity } from "./rowIdentity";

const cols: ColumnMeta[] = [
  { name: "id", dataType: "integer", nullable: false, isPrimaryKey: true },
  { name: "name", dataType: "text", nullable: true, isPrimaryKey: false },
];

const row: DbValue[] = [
  { type: "int64", value: "42" },
  { type: "text", value: "Alice" },
];

describe("computeRowIdentity", () => {
  it("computes primaryKey and uniqueKey identically", () => {
    const pk = computeRowIdentity({
      cells: row,
      columns: cols,
      mode: "primaryKey",
      keyColumns: ["id"],
      existingIdx: 0,
    });
    const uk = computeRowIdentity({
      cells: row,
      columns: cols,
      mode: "uniqueKey",
      keyColumns: ["id"],
      existingIdx: 0,
    });
    expect(pk).not.toBeNull();
    expect(pk?.rowKey).toBe(uk?.rowKey);
    expect(pk?.rowRef.matchValues).toEqual({ id: { type: "int64", value: "42" } });
  });

  it("computes hiddenRowId with rid key and full comparable matchValues", () => {
    const loc: DbValue = { type: "text", value: "16384:(0,1)" };
    const res = computeRowIdentity({
      cells: row,
      columns: cols,
      mode: "hiddenRowId",
      keyColumns: [],
      rowLocators: [loc],
      existingIdx: 0,
    });
    expect(res?.rowKey).toBe("rid:16384:(0,1)");
    expect(res?.rowRef.rowLocator).toEqual(loc);
    expect(res?.rowRef.matchValues).toEqual({
      id: { type: "int64", value: "42" },
      name: { type: "text", value: "Alice" },
    });
  });

  it("computes virtualKey and allColumns", () => {
    const vk = computeRowIdentity({
      cells: row,
      columns: cols,
      mode: "virtualKey",
      keyColumns: ["name"],
      existingIdx: 3,
    });
    expect(vk?.rowKey).toBe("row:3");
    expect(vk?.rowRef.matchValues).toEqual({ name: { type: "text", value: "Alice" } });

    const all = computeRowIdentity({
      cells: row,
      columns: cols,
      mode: "allColumns",
      keyColumns: [],
      existingIdx: 5,
    });
    expect(all?.rowKey).toBe("row:5");
    expect(Object.keys(all?.rowRef.matchValues ?? {})).toEqual(["id", "name"]);
  });
});
