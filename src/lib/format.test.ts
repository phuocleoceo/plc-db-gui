import { describe, expect, it } from "vitest";
import type { ColumnMeta, DbValue } from "./bindings";
import { errorText, formatGridSelection, quoteIdent, sqlLiteral } from "./format";

const text = (value: string): DbValue => ({ type: "text", value });
const column = (name: string, isPrimaryKey = false): ColumnMeta => ({
  name,
  dataType: "text",
  nullable: true,
  isPrimaryKey,
});

describe("SQL copied from the grid", () => {
  it("quotes identifiers like the engine does", () => {
    expect(quoteIdent("a`b", "mySql")).toBe("`a``b`");
    expect(quoteIdent("a]b", "mssql")).toBe("[a]]b]");
    expect(quoteIdent('a"b', "postgres")).toBe('"a""b"');
  });

  it("escapes values like the engine does", () => {
    expect(sqlLiteral(text("a\\'b"), "mySql")).toBe("'a\\\\''b'");
    expect(sqlLiteral(text("a\\'b"), "postgres")).toBe("'a\\''b'");
    expect(sqlLiteral(text("Việt"), "mssql")).toBe("N'Việt'");
    expect(sqlLiteral({ type: "bool", value: true }, "sqlite")).toBe("1");
    expect(sqlLiteral({ type: "decimal", value: "1; DROP" }, "postgres")).toBe("'1; DROP'");
    expect(sqlLiteral({ type: "timestamp", value: "2024-05-01T10:20:30Z" }, "oracle")).toBe(
      "TIMESTAMP '2024-05-01 10:20:30 +00:00'",
    );
  });

  it("matches the key in UPDATE, or every column without one", () => {
    const row = [text("1"), text("x")];
    expect(
      formatGridSelection("t", [column("id", true), column("v")], [row], [1], "sqlUpdate", "mySql"),
    ).toBe("UPDATE `t` SET `v` = 'x' WHERE `id` = '1';");
    expect(
      formatGridSelection("t", [column("id"), column("v")], [row], [1], "sqlUpdate", "sqlite"),
    ).toBe(`UPDATE "t" SET "v" = 'x' WHERE "id" = '1' AND "v" = 'x';`);
  });
});

it("reads the message of a failed command", () => {
  expect(errorText({ code: "X", message: "no access" })).toBe("no access");
  expect(errorText("plain")).toBe("plain");
});
