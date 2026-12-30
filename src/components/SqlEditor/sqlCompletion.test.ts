import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import type { DatabaseEngine, SchemaCache } from "../../lib/bindings";
import {
  buildSchemaCompletionSource,
  compileCompletionIndex,
  extractAliasesFromStatement,
  formatQualifiedTable,
  formatSqlIdentifier,
} from "./sqlCompletion";

const ORACLE_CACHE: SchemaCache = {
  database: "ORCL",
  schemas: ["APP", "HR"],
  version: 1,
  partial: false,
  error: null,
  tableHashes: {},
  tables: [
    {
      schema: "HR",
      name: "EMPLOYEES",
      kind: "table",
      columns: [
        { name: "EMPLOYEE_ID", dataType: "NUMBER", isPrimaryKey: true },
        { name: "FIRST_NAME", dataType: "VARCHAR2", isPrimaryKey: false },
      ],
    },
    {
      schema: "APP",
      name: "EMPLOYEES",
      kind: "table",
      columns: [
        { name: "ID", dataType: "NUMBER", isPrimaryKey: true },
        { name: "EMAIL", dataType: "VARCHAR2", isPrimaryKey: false },
      ],
    },
    {
      schema: "HR",
      name: "mixed_case",
      kind: "table",
      columns: [{ name: "col_a", dataType: "VARCHAR2", isPrimaryKey: false }],
    },
  ],
};

function completeAt(doc: string, pos: number, cache: SchemaCache, engine: DatabaseEngine) {
  const index = compileCompletionIndex(cache, engine);
  const source = buildSchemaCompletionSource(index, engine);
  const state = EditorState.create({ doc });
  const ctx = new CompletionContext(state, pos, false);
  return source(ctx);
}

describe("SQL completion with schema qualification", () => {
  it("inserts schema.table when selecting an unqualified table completion on Oracle", () => {
    const doc = "SELECT * FROM EMP";
    const res = completeAt(doc, doc.length, ORACLE_CACHE, "oracle");
    expect(res).not.toBeNull();
    const hrEmp = res?.options.find((o) => o.label === "EMPLOYEES" && o.detail === "HR");
    const appEmp = res?.options.find((o) => o.label === "EMPLOYEES" && o.detail === "APP");
    expect(hrEmp?.apply).toBe("HR.EMPLOYEES");
    expect(appEmp?.apply).toBe("APP.EMPLOYEES");
  });

  it("quotes identifiers when needed for the engine dialect", () => {
    expect(formatSqlIdentifier("EMPLOYEES", "oracle")).toBe("EMPLOYEES");
    expect(formatSqlIdentifier("mixed_case", "oracle")).toBe('"mixed_case"');
    expect(formatQualifiedTable("HR", "mixed_case", "oracle")).toBe('HR."mixed_case"');

    expect(formatSqlIdentifier("users", "postgres")).toBe("users");
    expect(formatSqlIdentifier("UserEvents", "postgres")).toBe('"UserEvents"');
    expect(formatQualifiedTable("public", "UserEvents", "postgres")).toBe('public."UserEvents"');

    expect(formatQualifiedTable("my-db", "orders", "mySql")).toBe("`my-db`.orders");
    expect(formatQualifiedTable("dbo", "Order Items", "mssql")).toBe("dbo.[Order Items]");
    expect(formatQualifiedTable(null, "items", "sqlite")).toBe("items");
  });

  it("does not duplicate schema prefix when completing after `SCHEMA.`", () => {
    const doc = "SELECT * FROM HR.EMP";
    const res = completeAt(doc, doc.length, ORACLE_CACHE, "oracle");
    expect(res).not.toBeNull();
    expect(res?.from).toBe("SELECT * FROM HR.".length);
    const hrEmp = res?.options.find((o) => o.label === "EMPLOYEES");
    expect(hrEmp?.apply).toBe("EMPLOYEES");
    const mixed = res?.options.find((o) => o.label === "mixed_case");
    expect(mixed?.apply).toBe('"mixed_case"');
  });

  it("resolves columns for the exact schema when duplicate table names exist", () => {
    const hrDoc = "SELECT * FROM HR.EMPLOYEES e WHERE e.";
    const hrRes = completeAt(hrDoc, hrDoc.length, ORACLE_CACHE, "oracle");
    expect(hrRes?.options.map((o) => o.label)).toEqual(["EMPLOYEE_ID", "FIRST_NAME"]);

    const appDoc = "SELECT * FROM APP.EMPLOYEES e WHERE e.";
    const appRes = completeAt(appDoc, appDoc.length, ORACLE_CACHE, "oracle");
    expect(appRes?.options.map((o) => o.label)).toEqual(["ID", "EMAIL"]);
  });

  it("resolves columns for `SCHEMA.TABLE.` direct qualification", () => {
    const doc = "SELECT APP.EMPLOYEES.";
    const res = completeAt(doc, doc.length, ORACLE_CACHE, "oracle");
    expect(res?.options.map((o) => o.label)).toEqual(["ID", "EMAIL"]);
  });

  it("extracts schema-qualified tables and ignores SQL clause keywords as aliases", () => {
    const aliases = extractAliasesFromStatement(
      'SELECT * FROM "HR"."EMPLOYEES" FETCH FIRST 10 ROWS ONLY',
    );
    expect(aliases.get("HR.EMPLOYEES")).toBe("HR.EMPLOYEES");
    expect(aliases.get("EMPLOYEES")).toBe("HR.EMPLOYEES");
    expect(aliases.has("FETCH")).toBe(false);
  });

  it("suggests schema names and preserves pre-filtering on >500 tables", () => {
    const bigCache: SchemaCache = {
      ...ORACLE_CACHE,
      tables: Array.from({ length: 505 }, (_, i) => ({
        schema: i % 2 === 0 ? "HR" : "FIN",
        name: `TBL_${i}`,
        kind: "table" as const,
        columns: [],
      })),
    };
    const doc = "SELECT * FROM TBL_42";
    const res = completeAt(doc, doc.length, bigCache, "oracle");
    const opt = res?.options.find((o) => o.label === "TBL_42");
    expect(opt?.apply).toBe("HR.TBL_42");
  });
});
