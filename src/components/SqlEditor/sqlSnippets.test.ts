import { describe, expect, it } from "vitest";
import { translate } from "../../lib/i18n";
import {
  expandSnippetPlainText,
  getAllSnippets,
  getUpsertSnippetForEngine,
} from "./sqlSnippets";

describe("sqlSnippets", () => {
  it("generates dialect-specific upsert snippets", () => {
    expect(getUpsertSnippetForEngine("postgres").sql).toContain("ON CONFLICT");
    expect(getUpsertSnippetForEngine("mySql").sql).toContain("ON DUPLICATE KEY UPDATE");
    expect(getUpsertSnippetForEngine("mssql").sql).toContain("MERGE INTO");
  });

  it("merges custom snippets ahead of built-ins and respects engine filter", () => {
    const snippets = getAllSnippets("postgres", [
      { id: "c1", trigger: "pg_only", label: "PG", sql: "SELECT 1;", engine: "postgres" },
      { id: "c2", trigger: "mysql_only", label: "MySQL", sql: "SELECT 1;", engine: "mySql" },
    ]);
    expect(snippets.some((s) => s.trigger === "pg_only")).toBe(true);
    expect(snippets.some((s) => s.trigger === "mysql_only")).toBe(false);
    expect(snippets.some((s) => s.trigger === "upsert")).toBe(true);
  });

  it("strips CodeMirror placeholder braces when expanding plain text", () => {
    expect(expandSnippetPlainText("SELECT * FROM ${users} LIMIT ${10};")).toBe(
      "SELECT * FROM users LIMIT 10;",
    );
  });
});

describe("i18n translate", () => {
  it("translates keys for English and Vietnamese", () => {
    expect(translate("en", "app.newQuery")).toBe("New Query");
    expect(translate("vi", "app.newQuery")).toBe("Truy vấn mới");
    expect(translate("vi", "app.auditLog")).toBe("Nhật ký Audit");
  });
});
