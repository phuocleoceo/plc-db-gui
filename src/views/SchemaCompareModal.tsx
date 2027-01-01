import { Copy, FileCode2, GitCompareArrows, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, ModalDialog, Select } from "../components/ui/primitives";
import { api, type TableAlterOp, type TableStructure } from "../lib/bindings";
import { errorText } from "../lib/format";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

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

  useEffect(() => {
    if (!open) return;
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
      for (const t of dstOnlyTables) {
        if (!srcNames.has(t.name)) {
          results.push({
            table: t.name,
            status: "extra_in_target",
            details: ["Exists only in target schema (not dropped automatically)"],
            migrationSql: [
              `-- Table "${t.name}" exists only in target; review before dropping:\n-- DROP TABLE ${dstSchemaVal ? `"${dstSchemaVal}"."${t.name}"` : `"${t.name}"`}`,
            ],
          });
        }
      }

      // 3. Common tables -> compare columns, PK, indexes, FKs, unique constraints, comments in parallel
      const common = srcOnlyTables.filter((t) => dstNames.has(t.name));
      const commonDiffs = await mapConcurrent(common, 5, async (t): Promise<TableDiffItem | null> => {
        const [srcSt, dstSt]: [TableStructure, TableStructure] = await Promise.all([
          api.getTableStructure(sourceSessionId, srcSchemaVal, t.name),
          api.getTableStructure(targetSessionId, dstSchemaVal, t.name),
        ]);

        const details: string[] = [];
        const ops: TableAlterOp[] = [];

        const srcCols = new Map(srcSt.columns.map((c) => [c.name, c]));
        const dstCols = new Map(dstSt.columns.map((c) => [c.name, c]));

        for (const [name, col] of srcCols) {
          const other = dstCols.get(name);
          if (!other) {
            details.push(`+ Add column ${name} (${col.dataType})`);
            ops.push({ op: "addColumn", column: col });
          } else if (
            other.dataType.toLowerCase() !== col.dataType.toLowerCase() ||
            other.nullable !== col.nullable ||
            (other.defaultValue ?? "") !== (col.defaultValue ?? "")
          ) {
            details.push(
              `~ Alter column ${name}: ${other.dataType}${other.nullable ? "" : " NOT NULL"} → ${col.dataType}${col.nullable ? "" : " NOT NULL"}`,
            );
            ops.push({ op: "alterColumn", column: col });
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

        const srcIdxNames = new Set(srcSt.indexes.filter((i) => !i.isPrimary).map((i) => i.name));
        const dstIdxNames = new Set(dstSt.indexes.filter((i) => !i.isPrimary).map((i) => i.name));
        for (const idx of srcSt.indexes) {
          if (!idx.isPrimary && !dstIdxNames.has(idx.name)) {
            details.push(`+ Add index ${idx.name} (${idx.columns.join(", ")})`);
            ops.push({ op: "addIndex", index: idx });
          }
        }
        for (const idx of dstSt.indexes) {
          if (!idx.isPrimary && !srcIdxNames.has(idx.name)) {
            details.push(`- Drop index ${idx.name}`);
            ops.push({ op: "dropIndex", name: idx.name });
          }
        }

        // Foreign Keys diff
        const srcFkNames = new Set(srcSt.foreignKeys.map((f) => f.name));
        const dstFkNames = new Set(dstSt.foreignKeys.map((f) => f.name));
        for (const fk of srcSt.foreignKeys) {
          if (!dstFkNames.has(fk.name)) {
            details.push(
              `+ Add FK ${fk.name} (${fk.columns.join(", ")} → ${fk.refTable}(${fk.refColumns.join(", ")}))`,
            );
            ops.push({ op: "addForeignKey", fk });
          }
        }
        for (const fk of dstSt.foreignKeys) {
          if (!srcFkNames.has(fk.name)) {
            details.push(`- Drop FK ${fk.name}`);
            ops.push({ op: "dropForeignKey", name: fk.name });
          }
        }

        // Unique Constraints diff
        const srcUqNames = new Set(srcSt.uniqueConstraints.map((u) => u.name));
        const dstUqNames = new Set(dstSt.uniqueConstraints.map((u) => u.name));
        for (const uq of srcSt.uniqueConstraints) {
          if (!dstUqNames.has(uq.name)) {
            details.push(`+ Add Unique ${uq.name} (${uq.columns.join(", ")})`);
            ops.push({ op: "addUniqueConstraint", constraint: uq });
          }
        }
        for (const uq of dstSt.uniqueConstraints) {
          if (!srcUqNames.has(uq.name)) {
            details.push(`- Drop Unique ${uq.name}`);
            ops.push({ op: "dropUniqueConstraint", name: uq.name });
          }
        }

        // Table Comment diff
        const srcComment = (srcSt.comment ?? "").trim();
        const dstComment = (dstSt.comment ?? "").trim();
        if (srcComment !== dstComment) {
          details.push(`~ Table comment: "${dstComment || "(none)"}" → "${srcComment || "(none)"}"`);
          ops.push({ op: "setTableComment", comment: srcComment || null });
        }

        if (ops.length === 0) return null;
        const sql = await api.previewAlterTable(targetSessionId, {
          schema: dstSchemaVal,
          table: t.name,
          operations: ops,
        });
        return {
          table: t.name,
          status: "modified",
          details,
          migrationSql: sql,
        };
      });
      for (const item of commonDiffs) {
        if (item) results.push(item);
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
                  <ul className="mt-1.5 space-y-0.5 font-mono text-[11px] text-muted">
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
