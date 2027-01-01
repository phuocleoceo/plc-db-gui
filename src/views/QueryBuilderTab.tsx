import {
  Check,
  Copy,
  Link2,
  Loader2,
  Play,
  Plus,
  Search,
  Table2,
  Trash2,
  Wand2,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Badge, Button, Input, Select } from "../components/ui/primitives";
import { api, type DatabaseEngine, type TableStructure } from "../lib/bindings";
import { errorText, quoteIdent } from "../lib/format";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

type JoinType = "INNER JOIN" | "LEFT JOIN" | "RIGHT JOIN" | "FULL OUTER JOIN";
type AggregateFn = "" | "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";
type WhereOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "LIKE" | "IN" | "IS NULL" | "IS NOT NULL";

interface BuilderTable {
  id: string;
  schema: string | null;
  name: string;
  alias: string;
  structure: TableStructure;
}

interface SelectedColumn {
  tableId: string;
  column: string;
  aggregate: AggregateFn;
  alias: string;
}

interface JoinClause {
  id: string;
  type: JoinType;
  leftTableId: string;
  leftCol: string;
  rightTableId: string;
  rightCol: string;
}

interface WhereClause {
  id: string;
  tableId: string;
  column: string;
  op: WhereOp;
  value: string;
}

interface OrderClause {
  id: string;
  tableId: string;
  column: string;
  direction: "ASC" | "DESC";
}

function makeAlias(name: string, used: Set<string>): string {
  const base =
    name
      .split("_")
      .map((p) => p[0] ?? "")
      .join("")
      .toLowerCase()
      .replace(/[^a-z]/g, "")
      .slice(0, 3) || "t";
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}${i}`)) i += 1;
  return `${base}${i}`;
}

function qualifyTable(schema: string | null, name: string, engine: DatabaseEngine): string {
  const q = quoteIdent(name, engine);
  return schema ? `${quoteIdent(schema, engine)}.${q}` : q;
}

export function QueryBuilderTab({ tab }: { tab: WorkspaceTab }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const conn = useConnectionStore((s) => s.connections.find((c) => c.id === tab.connectionId));
  const schemaMeta = useSchemaStore((s) => s.bySession[tab.sessionId]);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const pushToast = useUiStore((s) => s.pushToast);

  const engine: DatabaseEngine = session?.engine ?? conn?.engine ?? "postgres";

  const [tableSearch, setTableSearch] = useState("");
  const [loadingTable, setLoadingTable] = useState<string | null>(null);
  const [tables, setTables] = useState<BuilderTable[]>([]);
  const [selectedCols, setSelectedCols] = useState<SelectedColumn[]>([]);
  const [joins, setJoins] = useState<JoinClause[]>([]);
  const [wheres, setWheres] = useState<WhereClause[]>([]);
  const [orders, setOrders] = useState<OrderClause[]>([]);
  const [distinct, setDistinct] = useState(false);
  const [limit, setLimit] = useState("100");
  const [copied, setCopied] = useState(false);

  const availableTables = useMemo(() => {
    if (!schemaMeta) return [];
    const list: { schema: string | null; name: string; kind: string }[] = [];
    for (const [sch, items] of Object.entries(schemaMeta.tablesBySchema)) {
      for (const t of items) {
        list.push({ schema: t.schema ?? (sch || null), name: t.name, kind: t.kind });
      }
    }
    const q = tableSearch.trim().toLowerCase();
    return list
      .filter((t) => (!q ? true : t.name.toLowerCase().includes(q) || (t.schema ?? "").toLowerCase().includes(q)))
      .slice(0, 200);
  }, [schemaMeta, tableSearch]);

  const handleAddTable = useCallback(
    async (schema: string | null, name: string) => {
      const id = `${schema ?? ""}.${name}`;
      if (tables.some((t) => t.id === id)) return;
      setLoadingTable(id);
      try {
        const structure = await api.getTableStructure(tab.sessionId, schema, name);
        const usedAliases = new Set(tables.map((t) => t.alias));
        const alias = makeAlias(name, usedAliases);
        const added: BuilderTable = { id, schema, name, alias, structure };

        // Auto-detect FK joins between the newly added table and existing tables
        const detectedJoins: JoinClause[] = [];
        for (const existing of tables) {
          for (const fk of structure.foreignKeys) {
            if (fk.refTable.toLowerCase() === existing.name.toLowerCase() && fk.columns[0] && fk.refColumns[0]) {
              detectedJoins.push({
                id: `j-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                type: "INNER JOIN",
                leftTableId: existing.id,
                leftCol: fk.refColumns[0],
                rightTableId: added.id,
                rightCol: fk.columns[0],
              });
            }
          }
          for (const fk of existing.structure.foreignKeys) {
            if (fk.refTable.toLowerCase() === added.name.toLowerCase() && fk.columns[0] && fk.refColumns[0]) {
              detectedJoins.push({
                id: `j-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                type: "INNER JOIN",
                leftTableId: existing.id,
                leftCol: fk.columns[0],
                rightTableId: added.id,
                rightCol: fk.refColumns[0],
              });
            }
          }
        }

        setTables((prev) => [...prev, added]);
        if (detectedJoins.length > 0) {
          setJoins((prev) => [...prev, detectedJoins[0]]);
        } else if (tables.length > 0) {
          // Create a placeholder join so user can pick columns easily
          setJoins((prev) => [
            ...prev,
            {
              id: `j-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
              type: "LEFT JOIN",
              leftTableId: tables[0].id,
              leftCol: tables[0].structure.columns[0]?.name ?? "id",
              rightTableId: added.id,
              rightCol: structure.columns[0]?.name ?? "id",
            },
          ]);
        }
        // Pre-select first 5 columns of first table
        if (tables.length === 0) {
          setSelectedCols(
            structure.columns.slice(0, 5).map((c) => ({
              tableId: added.id,
              column: c.name,
              aggregate: "",
              alias: "",
            })),
          );
        }
      } catch (err) {
        pushToast({ kind: "error", title: `Failed to inspect ${name}`, detail: errorText(err) });
      } finally {
        setLoadingTable(null);
      }
    },
    [tables, tab.sessionId, pushToast],
  );

  const handleRemoveTable = (id: string) => {
    setTables((prev) => prev.filter((t) => t.id !== id));
    setSelectedCols((prev) => prev.filter((c) => c.tableId !== id));
    setJoins((prev) => prev.filter((j) => j.leftTableId !== id && j.rightTableId !== id));
    setWheres((prev) => prev.filter((w) => w.tableId !== id));
    setOrders((prev) => prev.filter((o) => o.tableId !== id));
  };

  const toggleColumn = (tableId: string, column: string) => {
    setSelectedCols((prev) => {
      const exists = prev.some((c) => c.tableId === tableId && c.column === column);
      if (exists) return prev.filter((c) => !(c.tableId === tableId && c.column === column));
      return [...prev, { tableId, column, aggregate: "", alias: "" }];
    });
  };

  const tableById = useMemo(() => new Map(tables.map((t) => [t.id, t])), [tables]);

  const generatedSql = useMemo(() => {
    if (tables.length === 0) return "-- Select one or more tables on the left to build a SQL query.";

    const first = tables[0];
    const hasAgg = selectedCols.some((c) => c.aggregate !== "");

    const selectParts =
      selectedCols.length === 0
        ? [`${first.alias}.*`]
        : selectedCols.map((c) => {
            const tbl = tableById.get(c.tableId);
            const ref = `${tbl?.alias ?? "t"}.${quoteIdent(c.column, engine)}`;
            const expr = c.aggregate ? `${c.aggregate}(${ref})` : ref;
            return c.alias.trim() ? `${expr} AS ${quoteIdent(c.alias.trim(), engine)}` : expr;
          });

    const lines: string[] = [];
    const limNum = Math.max(0, Math.floor(Number(limit) || 0));
    const topClause = engine === "mssql" && limNum > 0 ? `TOP ${limNum} ` : "";
    lines.push(
      `SELECT ${distinct ? "DISTINCT " : ""}${topClause}\n  ${selectParts.join(",\n  ")}`,
    );
    lines.push(`FROM ${qualifyTable(first.schema, first.name, engine)} ${first.alias}`);

    for (const j of joins) {
      const leftT = tableById.get(j.leftTableId);
      const rightT = tableById.get(j.rightTableId);
      if (!leftT || !rightT) continue;
      lines.push(
        `${j.type} ${qualifyTable(rightT.schema, rightT.name, engine)} ${rightT.alias} ON ${leftT.alias}.${quoteIdent(j.leftCol, engine)} = ${rightT.alias}.${quoteIdent(j.rightCol, engine)}`,
      );
    }

    const validWheres = wheres.filter((w) => tableById.has(w.tableId) && w.column);
    if (validWheres.length > 0) {
      const conds = validWheres.map((w) => {
        const t = tableById.get(w.tableId)!;
        const lhs = `${t.alias}.${quoteIdent(w.column, engine)}`;
        if (w.op === "IS NULL" || w.op === "IS NOT NULL") return `${lhs} ${w.op}`;
        if (w.op === "IN") return `${lhs} IN (${w.value || "1, 2"})`;
        const isNum = /^-?\d+(\.\d+)?$/.test(w.value.trim());
        const rhs = isNum ? w.value.trim() : `'${w.value.replaceAll("'", "''")}'`;
        return `${lhs} ${w.op} ${rhs}`;
      });
      lines.push(`WHERE ${conds.join("\n  AND ")}`);
    }

    if (hasAgg) {
      const groupCols = selectedCols
        .filter((c) => !c.aggregate)
        .map((c) => {
          const t = tableById.get(c.tableId);
          return `${t?.alias ?? "t"}.${quoteIdent(c.column, engine)}`;
        });
      if (groupCols.length > 0) {
        lines.push(`GROUP BY ${groupCols.join(", ")}`);
      }
    }

    const validOrders = orders.filter((o) => tableById.has(o.tableId) && o.column);
    if (validOrders.length > 0) {
      lines.push(
        `ORDER BY ${validOrders
          .map((o) => {
            const t = tableById.get(o.tableId)!;
            return `${t.alias}.${quoteIdent(o.column, engine)} ${o.direction}`;
          })
          .join(", ")}`,
      );
    }

    if (limNum > 0 && engine !== "mssql") {
      if (engine === "oracle") lines.push(`FETCH FIRST ${limNum} ROWS ONLY`);
      else lines.push(`LIMIT ${limNum}`);
    }

    return `${lines.join("\n")};`;
  }, [tables, selectedCols, joins, wheres, orders, distinct, limit, tableById, engine]);

  const allColOptions = useMemo(
    () =>
      tables.flatMap((t) =>
        t.structure.columns.map((c) => ({
          value: `${t.id}::${c.name}`,
          label: `${t.alias}.${c.name}`,
        })),
      ),
    [tables],
  );

  return (
    <div className="flex h-full bg-background text-xs">
      {/* Left: Available Tables */}
      <div className="flex w-60 shrink-0 flex-col border-r border-border bg-surface">
        <div className="border-b border-border p-2.5">
          <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground">
            <Wand2 className="h-3.5 w-3.5 text-primary" />
            <span>Tables</span>
            <Badge>{availableTables.length}</Badge>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
            <Input
              value={tableSearch}
              onChange={(e) => setTableSearch(e.target.value)}
              placeholder="Filter tables..."
              className="h-7 pl-6 text-[11px]"
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {availableTables.map((t) => {
            const id = `${t.schema ?? ""}.${t.name}`;
            const added = tables.some((x) => x.id === id);
            return (
              <button
                key={id}
                type="button"
                disabled={added || loadingTable === id}
                onClick={() => void handleAddTable(t.schema, t.name)}
                className={`flex w-full items-center justify-between gap-1.5 rounded px-2 py-1 text-left ${
                  added
                    ? "bg-primary/10 text-primary"
                    : "text-foreground hover:bg-surface-muted"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Table2 className="h-3 w-3 shrink-0 text-muted" />
                  <span className="truncate">{t.name}</span>
                </span>
                {loadingTable === id ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : added ? (
                  <Check className="h-3 w-3 shrink-0" />
                ) : (
                  <Plus className="h-3 w-3 shrink-0 opacity-60" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Right: Visual Canvas + Clauses + Live SQL */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5">
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={distinct}
                onChange={(e) => setDistinct(e.target.checked)}
              />
              <span>DISTINCT</span>
            </label>
            <div className="flex items-center gap-1">
              <span className="text-muted">LIMIT</span>
              <Input
                type="number"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                className="h-6 w-20 text-xs"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                void navigator.clipboard.writeText(generatedSql);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
              Copy SQL
            </Button>
            <Button
              variant="primary"
              size="xs"
              disabled={tables.length === 0}
              onClick={() =>
                openQueryTab({
                  sessionId: tab.sessionId,
                  connectionId: tab.connectionId,
                  title: `Built: ${tables[0]?.name ?? "Query"}`,
                  sql: generatedSql,
                })
              }
            >
              <Play className="h-3.5 w-3.5" />
              Open in Query Tab
            </Button>
          </div>
        </div>

        {/* Builder Workspace */}
        <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-4">
          {tables.length === 0 ? (
            <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-border text-muted">
              Click tables from the sidebar to start building a visual query. Foreign key joins are
              detected automatically.
            </div>
          ) : (
            <>
              {/* Table Cards */}
              <div className="flex flex-wrap gap-3">
                {tables.map((t) => (
                  <div
                    key={t.id}
                    className="w-60 rounded-lg border border-border bg-surface shadow-xs"
                  >
                    <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
                      <div className="min-w-0">
                        <span className="font-semibold text-foreground">{t.name}</span>{" "}
                        <span className="font-mono text-[10px] text-primary">AS {t.alias}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveTable(t.id)}
                        className="rounded p-0.5 text-muted hover:text-danger"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                    <div className="max-h-48 overflow-y-auto p-1.5 space-y-0.5">
                      {t.structure.columns.map((c) => {
                        const sel = selectedCols.find(
                          (x) => x.tableId === t.id && x.column === c.name,
                        );
                        return (
                          <label
                            key={c.name}
                            className="flex cursor-pointer items-center justify-between gap-1 rounded px-1.5 py-0.5 hover:bg-surface-muted"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={Boolean(sel)}
                                onChange={() => toggleColumn(t.id, c.name)}
                              />
                              <span className="truncate font-mono text-[11px]">{c.name}</span>
                            </span>
                            <span className="truncate text-[10px] text-muted">{c.dataType}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>

              {/* Selected Columns & Aggregates */}
              {selectedCols.length > 0 && (
                <div className="rounded-md border border-border bg-surface p-2.5">
                  <div className="mb-2 font-semibold text-foreground">
                    Selected Columns ({selectedCols.length})
                  </div>
                  <div className="space-y-1.5">
                    {selectedCols.map((sc, idx) => {
                      const t = tableById.get(sc.tableId);
                      return (
                        <div
                          key={`${sc.tableId}.${sc.column}`}
                          className="flex flex-wrap items-center gap-2"
                        >
                          <code className="w-40 truncate font-mono text-[11px] text-foreground">
                            {t?.alias}.{sc.column}
                          </code>
                          <Select
                            size="xs"
                            className="w-28"
                            value={sc.aggregate || "NONE"}
                            onValueChange={(v) =>
                              setSelectedCols((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, aggregate: v === "NONE" ? "" : (v as AggregateFn) }
                                    : item,
                                ),
                              )
                            }
                            options={[
                              { value: "NONE", label: "No Agg" },
                              { value: "COUNT", label: "COUNT" },
                              { value: "SUM", label: "SUM" },
                              { value: "AVG", label: "AVG" },
                              { value: "MIN", label: "MIN" },
                              { value: "MAX", label: "MAX" },
                            ]}
                          />
                          <Input
                            value={sc.alias}
                            onChange={(e) =>
                              setSelectedCols((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, alias: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="AS alias..."
                            className="h-6 w-32 text-[11px]"
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Joins */}
              {tables.length >= 2 && (
                <div className="rounded-md border border-border bg-surface p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-semibold">
                      <Link2 className="h-3.5 w-3.5 text-primary" /> Joins ({joins.length})
                    </span>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setJoins((prev) => [
                          ...prev,
                          {
                            id: `j-${Date.now()}`,
                            type: "INNER JOIN",
                            leftTableId: tables[0].id,
                            leftCol: tables[0].structure.columns[0]?.name ?? "",
                            rightTableId: tables[1].id,
                            rightCol: tables[1].structure.columns[0]?.name ?? "",
                          },
                        ])
                      }
                    >
                      <Plus className="h-3 w-3" /> Add Join
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    {joins.map((j) => {
                      const lt = tableById.get(j.leftTableId);
                      const rt = tableById.get(j.rightTableId);
                      return (
                        <div key={j.id} className="flex flex-wrap items-center gap-1.5">
                          <Select
                            size="xs"
                            className="w-32"
                            value={j.type}
                            onValueChange={(v) =>
                              setJoins((prev) =>
                                prev.map((x) => (x.id === j.id ? { ...x, type: v as JoinType } : x)),
                              )
                            }
                            options={[
                              { value: "INNER JOIN", label: "INNER JOIN" },
                              { value: "LEFT JOIN", label: "LEFT JOIN" },
                              { value: "RIGHT JOIN", label: "RIGHT JOIN" },
                              { value: "FULL OUTER JOIN", label: "FULL OUTER" },
                            ]}
                          />
                          <Select
                            size="xs"
                            className="w-32"
                            value={j.leftCol}
                            onValueChange={(v) =>
                              setJoins((prev) =>
                                prev.map((x) => (x.id === j.id ? { ...x, leftCol: v } : x)),
                              )
                            }
                            options={(lt?.structure.columns ?? []).map((c) => ({
                              value: c.name,
                              label: `${lt?.alias}.${c.name}`,
                            }))}
                          />
                          <span className="text-muted">=</span>
                          <Select
                            size="xs"
                            className="w-32"
                            value={j.rightCol}
                            onValueChange={(v) =>
                              setJoins((prev) =>
                                prev.map((x) => (x.id === j.id ? { ...x, rightCol: v } : x)),
                              )
                            }
                            options={(rt?.structure.columns ?? []).map((c) => ({
                              value: c.name,
                              label: `${rt?.alias}.${c.name}`,
                            }))}
                          />
                          <button
                            type="button"
                            onClick={() => setJoins((prev) => prev.filter((x) => x.id !== j.id))}
                            className="rounded p-1 text-muted hover:text-danger"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* WHERE & ORDER BY */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <div className="rounded-md border border-border bg-surface p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold">WHERE Conditions</span>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setWheres((prev) => [
                          ...prev,
                          {
                            id: `w-${Date.now()}`,
                            tableId: tables[0].id,
                            column: tables[0].structure.columns[0]?.name ?? "",
                            op: "=",
                            value: "",
                          },
                        ])
                      }
                    >
                      <Plus className="h-3 w-3" /> Add Filter
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    {wheres.map((w) => (
                      <div key={w.id} className="flex items-center gap-1.5">
                        <Select
                          size="xs"
                          className="w-32"
                          value={`${w.tableId}::${w.column}`}
                          onValueChange={(v) => {
                            const [tId, col] = v.split("::");
                            setWheres((prev) =>
                              prev.map((x) => (x.id === w.id ? { ...x, tableId: tId, column: col } : x)),
                            );
                          }}
                          options={allColOptions}
                        />
                        <Select
                          size="xs"
                          className="w-24"
                          value={w.op}
                          onValueChange={(v) =>
                            setWheres((prev) =>
                              prev.map((x) => (x.id === w.id ? { ...x, op: v as WhereOp } : x)),
                            )
                          }
                          options={(
                            ["=", "!=", ">", ">=", "<", "<=", "LIKE", "IN", "IS NULL", "IS NOT NULL"] as const
                          ).map((op) => ({ value: op, label: op }))}
                        />
                        {w.op !== "IS NULL" && w.op !== "IS NOT NULL" && (
                          <Input
                            value={w.value}
                            onChange={(e) =>
                              setWheres((prev) =>
                                prev.map((x) => (x.id === w.id ? { ...x, value: e.target.value } : x)),
                              )
                            }
                            placeholder="value..."
                            className="h-6 flex-1 text-[11px]"
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => setWheres((prev) => prev.filter((x) => x.id !== w.id))}
                          className="rounded p-1 text-muted hover:text-danger"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-md border border-border bg-surface p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold">ORDER BY</span>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setOrders((prev) => [
                          ...prev,
                          {
                            id: `o-${Date.now()}`,
                            tableId: tables[0].id,
                            column: tables[0].structure.columns[0]?.name ?? "",
                            direction: "ASC",
                          },
                        ])
                      }
                    >
                      <Plus className="h-3 w-3" /> Add Sort
                    </Button>
                  </div>
                  <div className="space-y-1.5">
                    {orders.map((o) => (
                      <div key={o.id} className="flex items-center gap-1.5">
                        <Select
                          size="xs"
                          className="flex-1"
                          value={`${o.tableId}::${o.column}`}
                          onValueChange={(v) => {
                            const [tId, col] = v.split("::");
                            setOrders((prev) =>
                              prev.map((x) => (x.id === o.id ? { ...x, tableId: tId, column: col } : x)),
                            );
                          }}
                          options={allColOptions}
                        />
                        <Select
                          size="xs"
                          className="w-20"
                          value={o.direction}
                          onValueChange={(v) =>
                            setOrders((prev) =>
                              prev.map((x) =>
                                x.id === o.id ? { ...x, direction: v as "ASC" | "DESC" } : x,
                              ),
                            )
                          }
                          options={[
                            { value: "ASC", label: "ASC" },
                            { value: "DESC", label: "DESC" },
                          ]}
                        />
                        <button
                          type="button"
                          onClick={() => setOrders((prev) => prev.filter((x) => x.id !== o.id))}
                          className="rounded p-1 text-muted hover:text-danger"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Live SQL Output Panel */}
        <div className="border-t border-border bg-surface p-2.5">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
            Generated SQL
          </div>
          <pre className="max-h-40 overflow-auto rounded border border-border bg-background p-2.5 font-mono text-[11px] text-foreground">
            {generatedSql}
          </pre>
        </div>
      </div>
    </div>
  );
}
