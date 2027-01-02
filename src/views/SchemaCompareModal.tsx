import { Copy, FileCode2, GitCompareArrows, Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, ModalDialog, Select } from "../components/ui/primitives";
import { api, type TableAlterOp, type TableStructure } from "../lib/bindings";
import { errorText } from "../lib/format";
import { quoteTable } from "../lib/sqlHelpers";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

/** Normalizes SQL type aliases across dialects to avoid false-positive diffs (P3-08). */
function normalizeSqlType(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (s === "int4" || s === "int") return "integer";
  if (s === "int8") return "bigint";
  if (s === "int2") return "smallint";
  if (s === "bool") return "boolean";
  if (s === "float8") return "double precision";
  if (s === "float4") return "real";
  if (s.startsWith("character varying")) return s.replace("character varying", "varchar");
  if (s.startsWith("character(")) return s.replace("character(", "char(");
  return s;
}

interface TableDiffItem {
  table: string;
  status: "missing_in_target" | "extra_in_target" | "modified";
  details: string[];
  migrationSql: string[];
}

/** Runs async work over `items` with bounded concurrency. */
async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => runWorker()),
  );
  return results;
}

export function SchemaCompareModal() {
  const open = useUiStore((s) => s.schemaCompareOpen);
  const setOpen = useUiStore((s) => s.setSchemaCompareOpen);
  const pushToast = useUiStore((s) => s.pushToast);

  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const schemaBySession = useSchemaStore((s) => s.bySession);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);

  const sqlSessions = useMemo(
    () =>
      Object.values(activeSessions).filter(
        (s) => s.engine !== "redis" && s.engine !== "mongoDb",
      ),
    [activeSessions],
  );

  const [sourceSessionId, setSourceSessionId] = useState("");
  const [sourceSchema, setSourceSchema] = useState("");
  const [targetSessionId, setTargetSessionId] = useState("");
  const [targetSchema, setTargetSchema] = useState("");
  const [comparing, setComparing] = useState(false);
  const [diffs, setDiffs] = useState<TableDiffItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setError(null);
    setDiffs(null);
    if (sqlSessions.length > 0 && !sourceSessionId) {
      const s0 = sqlSessions[0].sessionId;
      const s1 = sqlSessions[1]?.sessionId ?? s0;
      setSourceSessionId(s0);
      setTargetSessionId(s1);
      setSourceSchema(schemaBySession[s0]?.schemas[0]?.name ?? "");
      setTargetSchema(
        schemaBySession[s1]?.schemas[s0 === s1 ? 1 : 0]?.name ??
          schemaBySession[s1]?.schemas[0]?.name ??
          "",
      );
    }
  }, [open, sqlSessions, sourceSessionId, schemaBySession]);

  const fullMigrationScript = useMemo(() => {
    if (!diffs || diffs.length === 0) return "";
    return diffs
      .flatMap((d) => [
        `-- Table: ${d.table} (${d.status})`,
        ...d.migrationSql.map((s) =>
          s.trim().startsWith("--") || s.trim().endsWith(";") ? s : `${s};`,
        ),
        "",
      ])
      .join("\n");
  }, [diffs]);

  if (!open) return null;

  const sourceSchemas = schemaBySession[sourceSessionId]?.schemas ?? [];
  const targetSchemas = schemaBySession[targetSessionId]?.schemas ?? [];

  const runCompare = async () => {
    if (!sourceSessionId || !targetSessionId) {
      setError("Connect at least one SQL session to compare schemas.");
      return;
    }
    setComparing(true);
    setError(null);
    setDiffs(null);
    try {
      const srcSchemaVal = sourceSchema || null;
      const dstSchemaVal = targetSchema || null;
      const [srcTables, dstTables] = await Promise.all([
        api.listTables(sourceSessionId, null, srcSchemaVal),
        api.listTables(targetSessionId, null, dstSchemaVal),
      ]);

      const srcOnlyTables = srcTables.filter((t) => t.kind === "table");
      const dstOnlyTables = dstTables.filter((t) => t.kind === "table");
      const srcNames = new Set(srcOnlyTables.map((t) => t.name));
      const dstNames = new Set(dstOnlyTables.map((t) => t.name));

      const results: TableDiffItem[] = [];

      // 1. Missing in target -> CREATE TABLE (bounded concurrency)
      const missingTables = srcOnlyTables.filter((t) => !dstNames.has(t.name));
      const missingDiffs = await mapConcurrent(missingTables, 5, async (t): Promise<TableDiffItem> => {
        const st = await api.getTableStructure(sourceSessionId, srcSchemaVal, t.name);
        const sql = await api.previewCreateTable(targetSessionId, {
          schema: dstSchemaVal,
          name: st.name,
          columns: st.columns,
          foreignKeys: st.foreignKeys,
          indexes: st.indexes,
          comment: st.comment ?? null,
        });
        return {
          table: t.name,
          status: "missing_in_target",
          details: [`Missing in target (${st.columns.length} columns)`],
          migrationSql: sql,
        };
      });
      results.push(...missingDiffs);

      // 2. Extra in target
      const targetEngine = activeSessions[targetSessionId]?.engine ?? "postgres";
      for (const t of dstOnlyTables) {
        if (!srcNames.has(t.name)) {
          const qualified = quoteTable(targetEngine, dstSchemaVal, t.name);
          results.push({
            table: t.name,
            status: "extra_in_target",
            details: ["Exists only in target schema (not dropped automatically)"],
            migrationSql: [
              `-- Table ${t.name} exists only in target; review before dropping:\n-- DROP TABLE ${qualified}`,
            ],
          });
        }
      }

      // 3. Common tables -> deep compare columns, PK, indexes, FKs, unique constraints, triggers, comments
      const common = srcOnlyTables.filter((t) => dstNames.has(t.name));
      const commonDiffs = await mapConcurrent(common, 5, async (t): Promise<TableDiffItem | null> => {
        const [srcSt, dstSt]: [TableStructure, TableStructure] = await Promise.all([
          api.getTableStructure(sourceSessionId, srcSchemaVal, t.name),
          api.getTableStructure(targetSessionId, dstSchemaVal, t.name),
        ]);

        const details: string[] = [];
        const ops: TableAlterOp[] = [];
        const extraSql: string[] = [];

        const srcCols = new Map(srcSt.columns.map((c) => [c.name, c]));
        const dstCols = new Map(dstSt.columns.map((c) => [c.name, c]));

        for (const [name, col] of srcCols) {
          const other = dstCols.get(name);
          if (!other) {
            details.push(`+ Add column ${name} (${col.dataType})`);
            ops.push({ op: "addColumn", column: col });
          } else {
            const typeDiff = normalizeSqlType(other.dataType) !== normalizeSqlType(col.dataType);
            const nullDiff = other.nullable !== col.nullable;
            const defDiff = (other.defaultValue ?? "").trim() !== (col.defaultValue ?? "").trim();
            const aiDiff = Boolean(other.isAutoIncrement) !== Boolean(col.isAutoIncrement);
            if (typeDiff || nullDiff || defDiff || aiDiff) {
              details.push(
                `~ Alter column ${name}: ${other.dataType}${other.nullable ? "" : " NOT NULL"} → ${col.dataType}${col.nullable ? "" : " NOT NULL"}${aiDiff ? " [auto-inc changed]" : ""}`,
              );
              ops.push({ op: "alterColumn", column: col });
            }
            const srcColComment = (col.comment ?? "").trim();
            const dstColComment = (other.comment ?? "").trim();
            if (srcColComment !== dstColComment) {
              details.push(`~ Column comment on ${name}: "${dstColComment || "(none)"}" → "${srcColComment || "(none)"}"`);
              ops.push({
                op: "setColumnComment",
                name,
                comment: srcColComment || null,
                column: col,
              });
            }
          }
        }
        for (const name of dstCols.keys()) {
          if (!srcCols.has(name)) {
            details.push(`- Drop column ${name}`);
            ops.push({ op: "dropColumn", name });
          }
        }

        const srcPk = (srcSt.primaryKey?.columns ?? []).join(",");
        const dstPk = (dstSt.primaryKey?.columns ?? []).join(",");
        if (srcPk !== dstPk) {
          details.push(`~ Primary Key: (${dstPk || "none"}) → (${srcPk || "none"})`);
          if (dstPk) {
            ops.push({ op: "dropPrimaryKey", name: dstSt.primaryKey?.name ?? `${t.name}_pkey` });
          }
          if (srcPk && srcSt.primaryKey) {
            ops.push({
              op: "setPrimaryKey",
              name: srcSt.primaryKey.name ?? `${t.name}_pkey`,
              columns: srcSt.primaryKey.columns,
            });
          }
        }

        // Deep Index diff (checks columns & uniqueness, not just name)
        const srcIdxMap = new Map(
          srcSt.indexes.filter((i) => !i.isPrimary).map((i) => [i.name, i]),
        );
        const dstIdxMap = new Map(
          dstSt.indexes.filter((i) => !i.isPrimary).map((i) => [i.name, i]),
        );
        for (const [name, idx] of srcIdxMap) {
          const other = dstIdxMap.get(name);
          if (!other) {
            details.push(`+ Add index ${name} (${idx.columns.join(", ")})`);
            ops.push({ op: "addIndex", index: idx });
          } else if (
            other.isUnique !== idx.isUnique ||
            other.columns.join(",") !== idx.columns.join(",")
          ) {
            details.push(
              `~ Modify index ${name}: (${other.columns.join(", ")}) → (${idx.columns.join(", ")})`,
            );
            ops.push({ op: "dropIndex", name });
            ops.push({ op: "addIndex", index: idx });
          }
        }
        for (const name of dstIdxMap.keys()) {
          if (!srcIdxMap.has(name)) {
            details.push(`- Drop index ${name}`);
            ops.push({ op: "dropIndex", name });
          }
        }

        // Deep Foreign Keys diff (columns, refTable, refColumns, ON DELETE, ON UPDATE)
        const srcFkMap = new Map(srcSt.foreignKeys.map((f) => [f.name, f]));
        const dstFkMap = new Map(dstSt.foreignKeys.map((f) => [f.name, f]));
        const fkSig = (f: TableStructure["foreignKeys"][number]) =>
          `${f.columns.join(",")}->${f.refTable}(${f.refColumns.join(",")})|del:${(f.onDelete ?? "").toUpperCase()}|upd:${(f.onUpdate ?? "").toUpperCase()}`;
        for (const [name, fk] of srcFkMap) {
          const other = dstFkMap.get(name);
          if (!other) {
            details.push(
              `+ Add FK ${name} (${fk.columns.join(", ")} → ${fk.refTable}(${fk.refColumns.join(", ")}))`,
            );
            ops.push({ op: "addForeignKey", fk });
          } else if (fkSig(other) !== fkSig(fk)) {
            details.push(`~ Modify FK ${name}: ${fkSig(other)} → ${fkSig(fk)}`);
            ops.push({ op: "dropForeignKey", name });
            ops.push({ op: "addForeignKey", fk });
          }
        }
        for (const name of dstFkMap.keys()) {
          if (!srcFkMap.has(name)) {
            details.push(`- Drop FK ${name}`);
            ops.push({ op: "dropForeignKey", name });
          }
        }

        // Unique Constraints diff
        const srcUqMap = new Map(srcSt.uniqueConstraints.map((u) => [u.name, u]));
        const dstUqMap = new Map(dstSt.uniqueConstraints.map((u) => [u.name, u]));
        for (const [name, uq] of srcUqMap) {
          const other = dstUqMap.get(name);
          if (!other) {
            details.push(`+ Add Unique ${name} (${uq.columns.join(", ")})`);
            ops.push({ op: "addUniqueConstraint", constraint: uq });
          } else if (other.columns.join(",") !== uq.columns.join(",")) {
            details.push(`~ Modify Unique ${name}: (${other.columns.join(", ")}) → (${uq.columns.join(", ")})`);
            ops.push({ op: "dropUniqueConstraint", name });
            ops.push({ op: "addUniqueConstraint", constraint: uq });
          }
        }
        for (const name of dstUqMap.keys()) {
          if (!srcUqMap.has(name)) {
            details.push(`- Drop Unique ${name}`);
            ops.push({ op: "dropUniqueConstraint", name });
          }
        }

        // Triggers diff (advisory DDL)
        const srcTrMap = new Map(srcSt.triggers.map((tr) => [tr.name, tr]));
        const dstTrMap = new Map(dstSt.triggers.map((tr) => [tr.name, tr]));
        for (const [name, tr] of srcTrMap) {
          const other = dstTrMap.get(name);
          if (!other) {
            details.push(`+ Missing trigger ${name} (${tr.timing} ${tr.event})`);
            if (tr.definition) extraSql.push(tr.definition);
            else extraSql.push(`-- Review and recreate trigger ${name} on ${t.name}`);
          } else if (
            other.timing !== tr.timing ||
            other.event !== tr.event ||
            (other.definition ?? "").trim() !== (tr.definition ?? "").trim()
          ) {
            details.push(`~ Trigger modified: ${name}`);
            if (tr.definition) extraSql.push(`-- Updated trigger ${name}:\n${tr.definition}`);
          }
        }
        for (const name of dstTrMap.keys()) {
          if (!srcTrMap.has(name)) {
            details.push(`- Extra trigger in target: ${name}`);
            extraSql.push(`-- Review extra trigger in target: ${name} on ${t.name}`);
          }
        }

        // Table Comment diff
        const srcComment = (srcSt.comment ?? "").trim();
        const dstComment = (dstSt.comment ?? "").trim();
        if (srcComment !== dstComment) {
          details.push(`~ Table comment: "${dstComment || "(none)"}" → "${srcComment || "(none)"}"`);
          ops.push({ op: "setTableComment", comment: srcComment || null });
        }

        if (ops.length === 0 && extraSql.length === 0) return null;
        const sql =
          ops.length > 0
            ? await api.previewAlterTable(targetSessionId, {
                schema: dstSchemaVal,
                table: t.name,
                operations: ops,
              })
            : [];
        return {
          table: t.name,
          status: "modified",
          details,
          migrationSql: [...sql, ...extraSql],
        };
      });
      for (const item of commonDiffs) {
        if (item) results.push(item);
      }

      // 4. Views diff (P3-08)
      const srcViews = srcTables.filter((t) => t.kind === "view" || t.kind === "materializedView");
      const dstViews = dstTables.filter((t) => t.kind === "view" || t.kind === "materializedView");
      const dstViewNames = new Set(dstViews.map((v) => v.name));
      const srcViewNames = new Set(srcViews.map((v) => v.name));
      for (const v of srcViews) {
        if (!dstViewNames.has(v.name)) {
          const ddl = await api
            .getDdl(sourceSessionId, v.kind === "materializedView" ? "materializedView" : "view", srcSchemaVal, v.name)
            .catch(() => `-- View ${v.name} missing in target`);
          results.push({
            table: `${v.name} (view)`,
            status: "missing_in_target",
            details: [`Missing ${v.kind} in target`],
            migrationSql: [ddl],
          });
        }
      }
      for (const v of dstViews) {
        if (!srcViewNames.has(v.name)) {
          results.push({
            table: `${v.name} (view)`,
            status: "extra_in_target",
            details: [`Extra ${v.kind} in target`],
            migrationSql: [
              `-- DROP ${v.kind === "materializedView" ? "MATERIALIZED VIEW" : "VIEW"} ${quoteTable(targetEngine, dstSchemaVal, v.name)}`,
            ],
          });
        }
      }

      setDiffs(results);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setComparing(false);
    }
  };

  const targetSession = activeSessions[targetSessionId];

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title="Schema Compare / Diff"
      description="Compare tables, columns, primary keys, and indexes between two schemas and generate a migration script."
      className="max-w-3xl"
    >
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-2 gap-3">
          {/* Source */}
          <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-2.5">
            <div className="font-semibold text-foreground">Source (Desired Schema)</div>
            <Select
              aria-label="Source session"
              value={sourceSessionId}
              onValueChange={(val) => {
                setSourceSessionId(val);
                setSourceSchema(schemaBySession[val]?.schemas[0]?.name ?? "");
              }}
              options={sqlSessions.map((s) => ({
                value: s.sessionId,
                label: `${s.connectionName} (${s.environment})`,
              }))}
            />
            {sourceSchemas.length > 0 && (
              <Select
                aria-label="Source schema"
                value={sourceSchema}
                onValueChange={setSourceSchema}
                options={sourceSchemas.map((sc) => ({ value: sc.name, label: sc.name }))}
              />
            )}
          </div>

          {/* Target */}
          <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-2.5">
            <div className="font-semibold text-foreground">Target (Schema to Update)</div>
            <Select
              aria-label="Target session"
              value={targetSessionId}
              onValueChange={(val) => {
                setTargetSessionId(val);
                setTargetSchema(schemaBySession[val]?.schemas[0]?.name ?? "");
              }}
              options={sqlSessions.map((s) => ({
                value: s.sessionId,
                label: `${s.connectionName} (${s.environment})`,
              }))}
            />
            {targetSchemas.length > 0 && (
              <Select
                aria-label="Target schema"
                value={targetSchema}
                onValueChange={setTargetSchema}
                options={targetSchemas.map((sc) => ({ value: sc.name, label: sc.name }))}
              />
            )}
          </div>
        </div>

        <div className="flex items-center justify-between">
          <Button
            variant="primary"
            size="sm"
            disabled={comparing || sqlSessions.length === 0}
            onClick={() => void runCompare()}
          >
            {comparing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <GitCompareArrows className="h-3.5 w-3.5" />
            )}
            Compare Schemas
          </Button>

          {fullMigrationScript && (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  void navigator.clipboard.writeText(fullMigrationScript);
                  pushToast({ kind: "success", title: "Copied migration SQL" });
                }}
              >
                <Copy className="h-3.5 w-3.5" /> Copy Migration SQL
              </Button>
              {targetSession && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    openQueryTab({
                      sessionId: targetSession.sessionId,
                      connectionId: targetSession.connectionId,
                      title: `Migration → ${targetSchema || targetSession.connectionName}`,
                      sql: fullMigrationScript,
                    });
                    setOpen(false);
                  }}
                >
                  <FileCode2 className="h-3.5 w-3.5" /> Open in Target Query Tab
                </Button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {error}
          </div>
        )}

        {diffs !== null && (
          <div className="max-h-80 space-y-2 overflow-y-auto rounded border border-border p-2">
            {diffs.length === 0 ? (
              <div className="py-8 text-center text-success font-medium">
                Schemas are structurally identical!
              </div>
            ) : (
              diffs.map((item) => (
                <div key={item.table} className="rounded border border-border bg-surface p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{item.table}</span>
                    <Badge
                      variant={
                        item.status === "missing_in_target"
                          ? "success"
                          : item.status === "extra_in_target"
                            ? "danger"
                            : "staging"
                      }
                    >
                      {item.status === "missing_in_target"
                        ? "Missing in Target"
                        : item.status === "extra_in_target"
                          ? "Extra in Target"
                          : "Modified"}
                    </Badge>
                  </div>
                  <ul className="mt-1.5 space-y-0.5 text-[11px] text-muted">
                    {item.details.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
