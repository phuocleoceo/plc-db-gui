import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Play, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Input, ModalDialog, Select, Switch } from "../components/ui/primitives";
import {
  api,
  type ColumnDef,
  type ExportFormat,
  type ImportColumnMapping,
  type ImportFormat,
  type ImportPreview,
  type IoProgressEvent,
} from "../lib/bindings";
import { formatBytes, errorText } from "../lib/format";
import { inferColumnTypesFromSamples } from "../lib/sqlHelpers";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";

export function ImportExportModal() {
  const target = useUiStore((s) => s.importExportTarget);
  const close = useUiStore((s) => s.closeImportExportModal);

  const [exportFormat, setExportFormat] = useState<ExportFormat>("csv");
  const [importFormat, setImportFormat] = useState<ImportFormat>("csv");
  const [filePath, setFilePath] = useState("");
  const [includeHeaders, setIncludeHeaders] = useState(true);
  const [includeDdl, setIncludeDdl] = useState(true);
  const [newTableName, setNewTableName] = useState("");
  const [inferredTypes, setInferredTypes] = useState<string[]>([]);
  const [truncateBeforeImport, setTruncateBeforeImport] = useState(false);
  const [useTransaction, setUseTransaction] = useState(true);
  const [csvDelimiter, setCsvDelimiter] = useState(",");
  const [csvEncoding, setCsvEncoding] = useState("utf-8");
  const [treatEmptyAsNull, setTreatEmptyAsNull] = useState(true);
  const [upsertConflictCols, setUpsertConflictCols] = useState("");
  const [stopOnError, setStopOnError] = useState(true);
  const [confirmProduction, setConfirmProduction] = useState(false);
  const session = useConnectionStore((s) => (target ? s.activeSessions[target.sessionId] : undefined));
  const isProd = session?.environment === "prod";
  const engine = session?.engine ?? "postgres";
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [mappings, setMappings] = useState<ImportColumnMapping[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<IoProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target) {
      setFilePath("");
      setPreview(null);
      setMappings([]);
      setProgress(null);
      setError(null);
      setActiveJobId(null);
      setConfirmProduction(false);
      setNewTableName("");
      setInferredTypes([]);
    }
  }, [target]);

  if (!target) return null;

  const handleChooseFile = async () => {
    if (target.mode === "export") {
      const ext = exportFormat === "sqlInsert" ? "sql" : exportFormat;
      const chosen = await saveDialog({
        defaultPath: `${target.table ?? "query_export"}.${ext}`,
      });
      if (chosen) setFilePath(chosen);
    } else if (target.mode === "import" || target.mode === "importNewTable") {
      const chosen = await openDialog({
        multiple: false,
        filters: [{ name: "Data Files", extensions: ["csv", "json", "ndjson", "jsonl", "xlsx"] }],
      });
      if (typeof chosen === "string") {
        setFilePath(chosen);
        const lower = chosen.toLowerCase();
        const detected: ImportFormat = lower.endsWith(".xlsx")
          ? "xlsx"
          : lower.endsWith(".ndjson") || lower.endsWith(".jsonl")
            ? "ndjson"
            : lower.endsWith(".json")
              ? "json"
              : "csv";
        setImportFormat(detected);
        if (target.mode === "importNewTable" && !newTableName.trim()) {
          const base =
            chosen
              .split(/[\\/]/)
              .pop()
              ?.replace(/\.[^.]+$/, "")
              .replace(/[^a-zA-Z0-9_]+/g, "_")
              .toLowerCase() || "imported_table";
          setNewTableName(base);
        }
        try {
          const p = await api.previewImport(chosen, detected, 20);
          setPreview(p);
          setMappings(
            p.sourceColumns.map((col) => ({
              sourceColumn: col,
              targetColumn: col,
              skip: false,
            })),
          );
          if (target.mode === "importNewTable") {
            setInferredTypes(inferColumnTypesFromSamples(p.sourceColumns, p.sampleRows, engine));
          }
        } catch (err) {
          setError(errorText(err));
        }
      }
    } else {
      const chosen = await openDialog({
        multiple: false,
        filters: [{ name: "SQL Scripts", extensions: ["sql"] }],
      });
      if (typeof chosen === "string") setFilePath(chosen);
    }
  };

  const handleStart = async () => {
    if (!filePath.trim()) {
      setError("Please select a file path first.");
      return;
    }
    const jobId = `io-${Date.now()}`;
    setActiveJobId(jobId);
    setError(null);
    try {
      if (target.mode === "export") {
        await api.exportData(
          {
            jobId,
            sessionId: target.sessionId,
            format: exportFormat,
            outputPath: filePath,
            schema: target.schema ?? null,
            table: target.table ?? null,
            customSql: target.customSql ?? null,
            batchSize: 1000,
            includeHeaders,
            includeDdl: exportFormat === "sqlInsert" && Boolean(target.table) && includeDdl,
          },
          setProgress,
        );
      } else if (target.mode === "import" || target.mode === "importNewTable") {
        let effectiveTable = target.table ?? "";
        if (target.mode === "importNewTable") {
          effectiveTable = newTableName.trim();
          if (!effectiveTable) {
            setError("Please enter a name for the new table.");
            return;
          }
          const activeCols: ColumnDef[] = mappings
            .map((m, idx) => ({ m, idx }))
            .filter(({ m }) => !m.skip && m.targetColumn.trim().length > 0)
            .map(({ m, idx }, ord) => ({
              name: m.targetColumn.trim(),
              dataType: inferredTypes[idx] || "TEXT",
              nullable: true,
              defaultValue: null,
              isPrimaryKey: false,
              isAutoIncrement: false,
              comment: null,
              ordinalPosition: ord + 1,
            }));
          if (activeCols.length === 0) {
            setError("Select at least one column to import.");
            return;
          }
          const ddlStmts = await api.previewCreateTable(target.sessionId, {
            schema: target.schema ?? null,
            name: effectiveTable,
            columns: activeCols,
            foreignKeys: [],
            indexes: [],
            comment: null,
          });
          await api.applyDdlStatements(target.sessionId, ddlStmts, confirmProduction);
          await loadSessionMetadata(target.sessionId, true);
        }
        await api.importData(
          {
            jobId,
            sessionId: target.sessionId,
            filePath,
            format: importFormat,
            schema: target.schema ?? null,
            targetTable: effectiveTable,
            mappings,
            batchSize: 500,
            truncateBeforeImport: target.mode === "import" ? truncateBeforeImport : false,
            useTransaction,
            delimiter: importFormat === "csv" ? csvDelimiter : null,
            encoding: importFormat === "csv" ? csvEncoding : null,
            treatEmptyAsNull,
            conflictColumns:
              target.mode === "import"
                ? upsertConflictCols
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
                : [],
          },
          setProgress,
          confirmProduction,
        );
      } else {
        await api.runSqlFile(
          {
            jobId,
            sessionId: target.sessionId,
            filePath,
            stopOnError,
            confirmProduction,
          },
          setProgress,
        );
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setActiveJobId(null);
    }
  };

  const handleCancel = async () => {
    if (activeJobId) {
      await api.cancelExecution(activeJobId);
    }
  };

  const pct =
    progress?.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesProcessed / progress.totalBytes) * 100))
      : null;

  const title =
    target.mode === "export"
      ? `Streaming Export — ${target.table ?? "Query Result"}`
      : target.mode === "importNewTable"
        ? `Import File to New Table${target.schema ? ` (${target.schema})` : ""}`
        : target.mode === "import"
          ? `Streaming Import — ${target.table ?? ""}`
          : "Run Large SQL File (Streaming)";

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !activeJobId) close();
      }}
      title={title}
      description="Processed natively in Rust with constant memory usage."
    >
      <div className="space-y-3 text-xs">
        {target.mode === "export" && (
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <span className="block font-medium text-muted">Export Format</span>
              <Select
                aria-label="Export Format"
                value={exportFormat}
                onValueChange={(val) => setExportFormat(val as ExportFormat)}
                options={[
                  { value: "csv", label: "CSV (.csv)" },
                  { value: "json", label: "JSON Array (.json)" },
                  { value: "ndjson", label: "Newline-Delimited JSON (.ndjson)" },
                  { value: "sqlInsert", label: "SQL INSERT Statements (.sql)" },
                  { value: "xlsx", label: "Excel Workbook (.xlsx)" },
                ]}
              />
            </div>
            <div className="flex flex-col justify-end gap-1.5 pt-2">
              <div className="flex items-center gap-2">
                <Switch checked={includeHeaders} onCheckedChange={setIncludeHeaders} />
                <span>Include Header Row</span>
              </div>
              {exportFormat === "sqlInsert" && target.table && !target.customSql && (
                <div className="flex items-center gap-2">
                  <Switch checked={includeDdl} onCheckedChange={setIncludeDdl} />
                  <span>Include CREATE TABLE DDL</span>
                </div>
              )}
            </div>
          </div>
        )}

        {target.mode === "importNewTable" && (
          <label className="block space-y-1">
            <span className="font-medium text-muted">New Table Name *</span>
            <Input
              value={newTableName}
              onChange={(e) => setNewTableName(e.target.value)}
              placeholder="imported_orders"
            />
          </label>
        )}

        {/* File Picker */}
        <label className="block space-y-1">
          <span className="font-medium text-muted">
            {target.mode === "export" ? "Output File Path" : "Source File Path"}
          </span>
          <div className="flex gap-1.5">
            <Input
              value={filePath}
              onChange={(e) => setFilePath(e.target.value)}
              placeholder="/path/to/file..."
            />
            <Button variant="outline" onClick={handleChooseFile}>
              <FolderOpen className="h-3.5 w-3.5" /> Browse
            </Button>
          </div>
        </label>

        {(target.mode === "import" || target.mode === "importNewTable") && preview && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold">
                Column Mapping ({formatBytes(preview.totalFileBytes)})
              </span>
              {target.mode === "import" && (
                <div className="flex items-center gap-2">
                  <Switch
                    checked={truncateBeforeImport}
                    onCheckedChange={setTruncateBeforeImport}
                  />
                  <span className="text-muted">Truncate table first</span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between rounded border border-border bg-background/60 px-3 py-2">
              <div>
                <div className="font-medium">All or Nothing</div>
                <div className="text-[11px] text-muted">
                  Import in one transaction: an error or cancel leaves the table unchanged. Turn off
                  for very large files.
                </div>
              </div>
              <Switch checked={useTransaction} onCheckedChange={setUseTransaction} />
            </div>

            {/* P3-09: CSV delimiter, encoding, empty-as-NULL & Upsert conflict keys */}
            <div className="grid grid-cols-2 gap-2 rounded border border-border bg-background/60 p-2.5 sm:grid-cols-3">
              {importFormat === "csv" && (
                <>
                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-muted">CSV Delimiter</span>
                    <Select
                      size="xs"
                      value={csvDelimiter}
                      onValueChange={setCsvDelimiter}
                      options={[
                        { value: ",", label: "Comma (,)" },
                        { value: ";", label: "Semicolon (;)" },
                        { value: "\t", label: "Tab (\\t)" },
                        { value: "|", label: "Pipe (|)" },
                      ]}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-muted">Encoding</span>
                    <Select
                      size="xs"
                      value={csvEncoding}
                      onValueChange={setCsvEncoding}
                      options={[
                        { value: "utf-8", label: "UTF-8" },
                        { value: "windows-1252", label: "Windows-1252" },
                        { value: "iso-8859-1", label: "ISO-8859-1" },
                        { value: "shift_jis", label: "Shift-JIS" },
                      ]}
                    />
                  </div>
                </>
              )}
              <div className="flex items-center gap-2 pt-3">
                <Switch checked={treatEmptyAsNull} onCheckedChange={setTreatEmptyAsNull} />
                <span className="text-[11px] text-muted">Empty string → NULL</span>
              </div>
              {target.mode === "import" && (
                <div className="col-span-full space-y-1 pt-1">
                  <span className="block text-[11px] font-medium text-muted">
                    Upsert Conflict Key Columns (optional, comma-separated, e.g. id or email)
                  </span>
                  <Input
                    value={upsertConflictCols}
                    onChange={(e) => setUpsertConflictCols(e.target.value)}
                    placeholder="Leave empty for normal INSERT"
                    className="h-6 text-[11px]"
                  />
                </div>
              )}
            </div>

            <div className="max-h-40 overflow-y-auto rounded border border-border">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-surface-muted/70 text-muted">
                  <tr>
                    <th className="px-2 py-1">Source Column</th>
                    <th className="px-2 py-1">Target Column</th>
                    {target.mode === "importNewTable" && <th className="px-2 py-1">Inferred Type</th>}
                    <th className="px-2 py-1">Skip</th>
                  </tr>
                </thead>
                <tbody>
                  {mappings.map((m, idx) => (
                    <tr key={m.sourceColumn} className="border-t border-border/60">
                      <td className="px-2 py-1">{m.sourceColumn}</td>
                      <td className="px-2 py-1">
                        <Input
                          value={m.targetColumn}
                          onChange={(e) =>
                            setMappings((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, targetColumn: e.target.value } : item,
                              ),
                            )
                          }
                          className="h-6 text-[11px]"
                        />
                      </td>
                      {target.mode === "importNewTable" && (
                        <td className="px-2 py-1">
                          <Input
                            value={inferredTypes[idx] ?? "TEXT"}
                            onChange={(e) =>
                              setInferredTypes((prev) =>
                                prev.map((t, i) => (i === idx ? e.target.value : t)),
                              )
                            }
                            className="h-6 w-32 text-[11px]"
                          />
                        </td>
                      )}
                      <td className="px-2 py-1">
                        <Switch
                          checked={m.skip}
                          onCheckedChange={(skip) =>
                            setMappings((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, skip } : item)),
                            )
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <div className="mb-1 text-[11px] font-semibold text-muted">
                Preview (first {preview.sampleRows.length} rows)
              </div>
              <div className="max-h-36 overflow-auto rounded border border-border">
                <table className="w-full tabular-nums text-[11px]">
                  <thead className="bg-surface-muted/70">
                    <tr>
                      {preview.sourceColumns.map((c) => (
                        <th key={c} className="border-b border-border px-2 py-1 text-left">
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sampleRows.slice(0, 10).map((row, rIdx) => (
                      <tr key={rIdx} className="border-b border-border/50">
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="max-w-36 truncate px-2 py-1">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {target.mode === "sqlFile" && (
          <div className="flex items-center justify-between rounded border border-border bg-background/60 px-3 py-2">
            <div>
              <div className="font-medium">Stop on First Error</div>
              <div className="text-[11px] text-muted">
                Disable to continue executing remaining statements if an error occurs.
              </div>
            </div>
            <Switch checked={stopOnError} onCheckedChange={setStopOnError} />
          </div>
        )}

        {(target.mode === "sqlFile" || target.mode === "import" || target.mode === "importNewTable") && isProd && (
          <label className="flex cursor-pointer items-center gap-2 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            <input
              type="checkbox"
              checked={confirmProduction}
              onChange={(e) => setConfirmProduction(e.target.checked)}
              className="rounded border-border accent-primary"
            />
            <span>
              {target.mode === "sqlFile"
                ? "Run every statement of this file on a Production connection, without further checks."
                : target.mode === "importNewTable"
                  ? "Confirm creating a new table and importing data on a Production connection."
                  : truncateBeforeImport
                    ? "Confirm TRUNCATING and importing data on a Production connection."
                    : "Confirm importing data into a Production table."}
            </span>
          </label>
        )}

        {/* Progress Bar */}
        {progress && (
          <div className="rounded border border-border bg-background/60 p-3 space-y-1.5">
            <div className="flex items-center justify-between font-medium">
              <span>{progress.message ?? progress.status}</span>
              <span className="tabular-nums text-muted">
                {progress.rowsProcessed.toLocaleString()} items • {formatBytes(progress.bytesProcessed)} •{" "}
                {progress.elapsedMs}ms
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-border">
              <div
                className={`h-full transition-all ${
                  progress.status === "failed"
                    ? "bg-danger"
                    : progress.status === "completed"
                      ? "bg-success"
                      : "bg-primary"
                }`}
                style={{ width: `${pct ?? (progress.status === "completed" ? 100 : 45)}%` }}
              />
            </div>
          </div>
        )}

        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-border pt-3">
          {activeJobId ? (
            <Button variant="danger" onClick={handleCancel}>
              <Square className="h-3.5 w-3.5" /> Cancel Job
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={close}>
                Close
              </Button>
              <Button
                variant="primary"
                onClick={handleStart}
                disabled={target.mode === "sqlFile" && isProd && !confirmProduction}
              >
                <Play className="h-3.5 w-3.5" /> Start Streaming
              </Button>
            </>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
