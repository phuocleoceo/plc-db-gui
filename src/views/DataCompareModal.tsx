import { Copy, FileCode2, GitCompareArrows, Loader2, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select } from "../components/ui/primitives";
import { api, type ColumnMeta, type ColumnSort, type DatabaseEngine, type DbValue } from "../lib/bindings";
import { errorText, formatDbValue, sqlLiteral as formatDialectSqlLiteral } from "../lib/format";
import { quoteIdent, quoteTable } from "../lib/sqlHelpers";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

interface RowDiffEntry {
  key: string;
  status: "added" | "removed" | "modified";
  changes: { column: string; before: string; after: string }[];
  sql: string;
}

function serializeTypedKeyPart(val: DbValue): unknown {
  if (val.type === "null") return { t: "null" };
  if (val.type === "bytes") return { t: "bytes", v: val.value.base64 };
  if (val.type === "truncated") return { t: "truncated", v: val.value.preview, n: val.value.total_bytes };
  if (val.type === "array") return { t: "array", v: val.value.map(serializeTypedKeyPart) };
  return { t: val.type, v: val.value };
}

function isUnsafeCompareValue(val: DbValue): boolean {
  return val.type === "truncated" || val.type === "bytes";
}

export function DataCompareModal() {
  const open = useUiStore((s) => s.dataCompareOpen);
  const setOpen = useUiStore((s) => s.setDataCompareOpen);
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

  const [srcSessionId, setSrcSessionId] = useState("");
  const [srcTableKey, setSrcTableKey] = useState("");
  const [dstSessionId, setDstSessionId] = useState("");
  const [dstTableKey, setDstTableKey] = useState("");
  const [keyColOverride, setKeyColOverride] = useState("");
  const [rowLimit, setRowLimit] = useState(1000);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [diffs, setDiffs] = useState<RowDiffEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setError(null);
    setDiffs(null);
    if (sqlSessions.length > 0 && !srcSessionId) {
      const s0 = sqlSessions[0].sessionId;
      const s1 = sqlSessions[1]?.sessionId ?? s0;
      setSrcSessionId(s0);
      setDstSessionId(s1);
      const t0 = schemaBySession[s0]?.cache?.tables[0];
      const t1 = schemaBySession[s1]?.cache?.tables[0];
      if (t0) setSrcTableKey(`${t0.schema ?? ""}::${t0.name}`);
      if (t1) setDstTableKey(`${t1.schema ?? ""}::${t1.name}`);
    }
  }, [open, sqlSessions, srcSessionId, schemaBySession]);

  const fullSyncScript = useMemo(() => {
    if (!diffs || diffs.length === 0) return "";
    return diffs.map((d) => `${d.sql};`).join("\n");
  }, [diffs]);

  if (!open) return null;

  const srcTables = schemaBySession[srcSessionId]?.cache?.tables ?? [];
  const dstTables = schemaBySession[dstSessionId]?.cache?.tables ?? [];

  const parseKey = (key: string) => {
    const [sch, tbl] = key.split("::");
    return { schema: sch || null, table: tbl || "" };
  };

  const runDiff = async () => {
    const src = parseKey(srcTableKey);
    const dst = parseKey(dstTableKey);
    if (!srcSessionId || !dstSessionId || !src.table || !dst.table) {
      setError("Select both source and target tables.");
      return;
    }
    setRunning(true);
    setError(null);
    setDiffs(null);
    setProgress("Inspecting table keys...");
    cancelledRef.current = false;

    try {
      const overrideKeys = keyColOverride
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);

      // Inspect PKs so both tables are fetched deterministically in PK order (prevents physical-order drift)
      const [srcStruct, dstStruct] = await Promise.all([
        api.getTableStructure(srcSessionId, src.schema, src.table).catch(() => null),
        api.getTableStructure(dstSessionId, dst.schema, dst.table).catch(() => null),
      ]);

      const detectedPk =
        overrideKeys.length > 0
          ? overrideKeys
          : srcStruct?.primaryKey?.columns?.length
            ? srcStruct.primaryKey.columns
            : srcStruct?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [];
      const fallbackSortCol = srcStruct?.columns[0]?.name;
      const sortCols = detectedPk.length > 0 ? detectedPk : fallbackSortCol ? [fallbackSortCol] : [];
      const dstColNames = new Set((dstStruct?.columns ?? []).map((c) => c.name.toLowerCase()));
      const srcSorts: ColumnSort[] = sortCols.map((c) => ({ column: c, direction: "asc" }));
      const dstSorts: ColumnSort[] = sortCols
        .filter((c) => dstColNames.size === 0 || dstColNames.has(c.toLowerCase()))
        .map((c) => ({ column: c, direction: "asc" }));

      const fetchPaged = async (
        sessionId: string,
        schema: string | null,
        table: string,
        sorts: ColumnSort[],
        label: string,
      ): Promise<{ columns: ColumnMeta[]; rows: DbValue[][] }> => {
        const batchSize = Math.min(500, rowLimit);
        let columns: ColumnMeta[] = [];
        const allRows: DbValue[][] = [];
        let offset = 0;
        while (offset < rowLimit) {
          if (cancelledRef.current) throw new Error("Comparison cancelled");
          const limit = Math.min(batchSize, rowLimit - offset);
          const page = await api.queryTablePage(
            sessionId,
            `ddiff-${label}-${Date.now()}-${offset}`,
            {
              schema,
              table,
              limit,
              offset,
              sorts,
              filters: [],
              includeTotalCount: false,
              countMode: "none",
            },
          );
          if (columns.length === 0) columns = page.columns;
          allRows.push(...page.rows);
          setProgress(`Loaded ${allRows.length.toLocaleString()} ${label} rows...`);
          if (!page.hasMore || page.rows.length < limit) break;
          offset += page.rows.length;
        }
        return { columns, rows: allRows };
      };

      const [srcPage, dstPage] = await Promise.all([
        fetchPaged(srcSessionId, src.schema, src.table, srcSorts, "source"),
        fetchPaged(dstSessionId, dst.schema, dst.table, dstSorts, "target"),
      ]);

      const effectiveKeys =
        overrideKeys.length > 0
          ? overrideKeys
          : detectedPk.length > 0
            ? detectedPk
            : srcPage.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
      if (effectiveKeys.length === 0 && srcPage.columns[0]) {
        effectiveKeys.push(srcPage.columns[0].name);
      }

      const dstEngine: DatabaseEngine = activeSessions[dstSessionId]?.engine ?? "postgres";
      const dstQualified = quoteTable(dstEngine, dst.schema, dst.table);

      const rowToMap = (cols: { name: string }[], row: DbValue[]) => {
        const m = new Map<string, DbValue>();
        cols.forEach((c, i) => m.set(c.name, row[i] ?? { type: "null" }));
        return m;
      };
      const keyOf = (rowMap: Map<string, DbValue>) =>
        JSON.stringify(
          effectiveKeys.map((k) => serializeTypedKeyPart(rowMap.get(k) ?? { type: "null" })),
        );
      const displayKeyOf = (rowMap: Map<string, DbValue>) =>
        effectiveKeys.map((k) => formatDbValue(rowMap.get(k) ?? { type: "null" })).join(", ");

      const srcMap = new Map<string, Map<string, DbValue>>();
      for (const r of srcPage.rows) {
        const m = rowToMap(srcPage.columns, r);
        srcMap.set(keyOf(m), m);
      }
      const dstMap = new Map<string, Map<string, DbValue>>();
      for (const r of dstPage.rows) {
        const m = rowToMap(dstPage.columns, r);
        dstMap.set(keyOf(m), m);
      }

      const commonCols = srcPage.columns
        .map((c) => c.name)
        .filter((name) => dstPage.columns.some((dc) => dc.name === name));

      let skippedTruncatedCount = 0;

      const whereClause = (rowMap: Map<string, DbValue>) =>
        effectiveKeys
          .map((k) => {
            const v = rowMap.get(k) ?? { type: "null" };
            return v.type === "null"
              ? `${quoteIdent(dstEngine, k)} IS NULL`
              : `${quoteIdent(dstEngine, k)} = ${formatDialectSqlLiteral(v, dstEngine)}`;
          })
          .join(" AND ");

      const out: RowDiffEntry[] = [];

      // Added or Modified
      for (const [key, sRow] of srcMap) {
        const dRow = dstMap.get(key);
        const labelKey = displayKeyOf(sRow);
        if (!dRow) {
          const hasTruncated = commonCols.some(
            (c) => (sRow.get(c) ?? { type: "null" }).type === "truncated",
          );
          if (hasTruncated) {
            skippedTruncatedCount += 1;
            out.push({
              key: labelKey,
              status: "added",
              changes: [
                {
                  column: effectiveKeys.join(","),
                  before: "(missing)",
                  after: `${labelKey} (contains truncated value — fetch full cell before syncing)`,
                },
              ],
              sql: `-- Skipped INSERT for (${labelKey}): row contains truncated preview values`,
            });
            continue;
          }
          const colsSql = commonCols.map((c) => quoteIdent(dstEngine, c)).join(", ");
          const valsSql = commonCols
            .map((c) => formatDialectSqlLiteral(sRow.get(c) ?? { type: "null" }, dstEngine))
            .join(", ");
          out.push({
            key: labelKey,
            status: "added",
            changes: [{ column: effectiveKeys.join(","), before: "(missing)", after: labelKey }],
            sql: `INSERT INTO ${dstQualified} (${colsSql}) VALUES (${valsSql})`,
          });
        } else {
          const changes: { column: string; before: string; after: string }[] = [];
          const sets: string[] = [];
          let rowHasTruncated = false;
          for (const col of commonCols) {
            const sv = sRow.get(col) ?? { type: "null" };
            const dv = dRow.get(col) ?? { type: "null" };
            const sKey = JSON.stringify(serializeTypedKeyPart(sv));
            const dKey = JSON.stringify(serializeTypedKeyPart(dv));
            if (sKey !== dKey) {
              const sStr = sv.type === "null" ? "NULL" : formatDbValue(sv);
              const dStr = dv.type === "null" ? "NULL" : formatDbValue(dv);
              if (sv.type === "truncated" || dv.type === "truncated") {
                rowHasTruncated = true;
                skippedTruncatedCount += 1;
                changes.push({
                  column: col,
                  before: dStr,
                  after: `${sStr} [truncated — skipped in SQL]`,
                });
                continue;
              }
              changes.push({ column: col, before: dStr, after: sStr });
              sets.push(`${quoteIdent(dstEngine, col)} = ${formatDialectSqlLiteral(sv, dstEngine)}`);
            }
          }
          if (changes.length > 0) {
            out.push({
              key: labelKey,
              status: "modified",
              changes,
              sql:
                sets.length > 0
                  ? `${rowHasTruncated ? "-- Warning: truncated column(s) omitted\n" : ""}UPDATE ${dstQualified} SET ${sets.join(", ")} WHERE ${whereClause(dRow)}`
                  : `-- Skipped UPDATE for (${labelKey}): only truncated columns differed`,
            });
          }
        }
      }
      if (skippedTruncatedCount > 0) {
        pushToast({
          kind: "warning",
          title: "Truncated values detected during comparison",
          detail: `${skippedTruncatedCount} truncated cell(s) were omitted from generated sync SQL to prevent data corruption.`,
        });
      }
      void isUnsafeCompareValue;

      // Removed (extra in target)
      for (const [key, dRow] of dstMap) {
        if (!srcMap.has(key)) {
          out.push({
            key,
            status: "removed",
            changes: [{ column: effectiveKeys.join(","), before: key, after: "(deleted)" }],
            sql: `DELETE FROM ${dstQualified} WHERE ${whereClause(dRow)}`,
          });
        }
      }

      setDiffs(out);
      setProgress(
        `Compared ${srcPage.rows.length.toLocaleString()} source vs ${dstPage.rows.length.toLocaleString()} target rows (ordered by ${effectiveKeys.join(", ")})`,
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRunning(false);
    }
  };

  const targetSession = activeSessions[dstSessionId];

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title="Data Compare (Row Diff)"
      description="Compare rows between two tables by key column(s) and generate an INSERT/UPDATE/DELETE sync script."
      className="max-w-3xl"
    >
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-2.5">
            <div className="font-semibold text-foreground">Source Table (Desired Data)</div>
            <Select
              aria-label="Source session"
              value={srcSessionId}
              onValueChange={(v) => {
                setSrcSessionId(v);
                const t = schemaBySession[v]?.cache?.tables[0];
                setSrcTableKey(t ? `${t.schema ?? ""}::${t.name}` : "");
              }}
              options={sqlSessions.map((s) => ({
                value: s.sessionId,
                label: `${s.connectionName} (${s.environment})`,
              }))}
            />
            <Select
              aria-label="Source table"
              value={srcTableKey}
              onValueChange={setSrcTableKey}
              options={srcTables.map((t) => ({
                value: `${t.schema ?? ""}::${t.name}`,
                label: t.schema ? `${t.schema}.${t.name}` : t.name,
              }))}
            />
          </div>

          <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-2.5">
            <div className="font-semibold text-foreground">Target Table (To Sync)</div>
            <Select
              aria-label="Target session"
              value={dstSessionId}
              onValueChange={(v) => {
                setDstSessionId(v);
                const t = schemaBySession[v]?.cache?.tables[0];
                setDstTableKey(t ? `${t.schema ?? ""}::${t.name}` : "");
              }}
              options={sqlSessions.map((s) => ({
                value: s.sessionId,
                label: `${s.connectionName} (${s.environment})`,
              }))}
            />
            <Select
              aria-label="Target table"
              value={dstTableKey}
              onValueChange={setDstTableKey}
              options={dstTables.map((t) => ({
                value: `${t.schema ?? ""}::${t.name}`,
                label: t.schema ? `${t.schema}.${t.name}` : t.name,
              }))}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={keyColOverride}
            onChange={(e) => setKeyColOverride(e.target.value)}
            placeholder="Match key column(s), blank = Primary Key"
            className="w-64"
          />
          <Select
            size="xs"
            aria-label="Row limit"
            className="w-36"
            value={String(rowLimit)}
            onValueChange={(v) => setRowLimit(Number(v))}
            options={[500, 1000, 2500, 5000, 10000].map((n) => ({
              value: String(n),
              label: `Up to ${n.toLocaleString()} rows`,
            }))}
          />
          {running ? (
            <Button
              variant="danger"
              size="xs"
              onClick={() => {
                cancelledRef.current = true;
              }}
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <Square className="h-3 w-3" />
              Cancel
            </Button>
          ) : (
            <Button variant="primary" size="xs" onClick={() => void runDiff()}>
              <GitCompareArrows className="h-3.5 w-3.5" />
              Compare Rows
            </Button>
          )}
          {fullSyncScript && (
            <div className="ml-auto flex gap-1.5">
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  void navigator.clipboard.writeText(fullSyncScript);
                  pushToast({ kind: "success", title: "Copied sync SQL" });
                }}
              >
                <Copy className="h-3.5 w-3.5" /> Copy SQL
              </Button>
              {targetSession && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    openQueryTab({
                      sessionId: targetSession.sessionId,
                      connectionId: targetSession.connectionId,
                      title: `Data Sync SQL`,
                      sql: fullSyncScript,
                    });
                    setOpen(false);
                  }}
                >
                  <FileCode2 className="h-3.5 w-3.5" /> Open in Query Tab
                </Button>
              )}
            </div>
          )}
        </div>

        {progress && <div className="text-[11px] text-muted">{progress}</div>}
        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {error}
          </div>
        )}

        {diffs !== null && (
          <div className="max-h-72 space-y-1.5 overflow-y-auto rounded border border-border p-2">
            {diffs.length === 0 ? (
              <div className="py-8 text-center font-medium text-success">
                All compared rows match identically!
              </div>
            ) : (
              diffs.slice(0, 200).map((d, i) => (
                <div key={`${d.key}-${i}`} className="rounded border border-border bg-surface p-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground">Key: {d.key}</span>
                    <Badge
                      variant={
                        d.status === "added"
                          ? "success"
                          : d.status === "removed"
                            ? "danger"
                            : "staging"
                      }
                    >
                      {d.status === "added"
                        ? "+ INSERT"
                        : d.status === "removed"
                          ? "- DELETE"
                          : "~ UPDATE"}
                    </Badge>
                  </div>
                  <div className="mt-1 space-y-0.5 text-[11px] text-muted">
                    {d.changes.map((c, ci) => (
                      <div key={ci}>
                        <strong>{c.column}</strong>: {c.before} →{" "}
                        <span className="text-foreground">{c.after}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
