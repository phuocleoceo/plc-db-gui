import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Download, FolderOpen, Loader2, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button, Input, ModalDialog, Switch } from "../components/ui/primitives";
import { api, type IoProgressEvent, type TableSummary } from "../lib/bindings";
import { errorText, formatBytes } from "../lib/format";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";

export function SchemaDumpModal() {
  const target = useUiStore((s) => s.schemaDumpTarget);
  const close = useUiStore((s) => s.closeSchemaDumpModal);
  const pushToast = useUiStore((s) => s.pushToast);

  const session = useConnectionStore((s) =>
    target ? s.activeSessions[target.sessionId] : undefined,
  );
  const schemaMeta = useSchemaStore((s) => (target ? s.bySession[target.sessionId] : undefined));
  const loadTablesForSchema = useSchemaStore((s) => s.loadTablesForSchema);

  const [tables, setTables] = useState<TableSummary[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [includeDdl, setIncludeDdl] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [outputPath, setOutputPath] = useState("");
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<IoProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);

  const schemaKey = target?.schema ?? "default";
  const cachedTables = schemaMeta?.tablesBySchema[schemaKey];

  useEffect(() => {
    if (!target) return;
    setError(null);
    setProgress(null);
    setActiveJobId(null);
    setOutputPath("");
    const loadList = async () => {
      const list =
        cachedTables ??
        (await loadTablesForSchema(target.sessionId, null, target.schema ?? null).catch(() => []));
      setTables(list);
      setSelected(new Set(list.map((t) => t.name)));
    };
    void loadList();
  }, [target, cachedTables, loadTablesForSchema]);

  const selectedTables = useMemo(
    () => tables.filter((t) => selected.has(t.name)),
    [tables, selected],
  );

  if (!target) return null;

  const dumping = Boolean(activeJobId);

  const handleBrowse = async () => {
    const chosen = await saveDialog({
      defaultPath: `${target.schema ?? session?.connectionName ?? "schema"}_dump.sql`,
      filters: [{ name: "SQL Dump", extensions: ["sql"] }],
    });
    if (chosen) setOutputPath(chosen);
  };

  const handleDump = async () => {
    if (!outputPath.trim()) {
      setError("Please select an output .sql file path.");
      return;
    }
    if (selectedTables.length === 0) {
      setError("Select at least one table or view.");
      return;
    }
    if (!includeDdl && !includeData) {
      setError("Enable Structure (DDL) and/or Data (INSERT).");
      return;
    }

    const jobId = `dump-${Date.now()}`;
    setActiveJobId(jobId);
    setProgress(null);
    setError(null);
    try {
      const done = await api.exportSchemaDump(
        {
          jobId,
          sessionId: target.sessionId,
          outputPath,
          tables: selectedTables.map((t) => ({
            schema: t.schema ?? null,
            name: t.name,
            isView: t.kind === "view" || t.kind === "materializedView",
          })),
          includeDdl,
          includeData,
          batchSize: 1000,
        },
        setProgress,
      );
      if (done.status === "completed") {
        pushToast({
          kind: "success",
          title: `Exported SQL dump (${selectedTables.length} objects, ${done.rowsProcessed.toLocaleString()} rows)`,
          detail: outputPath,
        });
        close();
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

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !dumping) close();
      }}
      title={`Export Schema SQL Dump — ${target.schema ?? "default"}`}
      description="Streams DDL structure and all table rows natively in Rust with constant memory usage."
      className="max-w-xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex items-center justify-between gap-3 rounded border border-border bg-surface-muted/40 px-3 py-2">
          <div className="flex items-center gap-2">
            <Switch checked={includeDdl} onCheckedChange={setIncludeDdl} />
            <span>Structure (CREATE TABLE / VIEW)</span>
          </div>
          <div className="flex items-center gap-2">
            <Switch checked={includeData} onCheckedChange={setIncludeData} />
            <span>Data (Streaming INSERTs)</span>
          </div>
        </div>

        <label className="block space-y-1">
          <span className="font-medium text-muted">Output SQL File</span>
          <div className="flex gap-1.5">
            <Input
              value={outputPath}
              onChange={(e) => setOutputPath(e.target.value)}
              placeholder="/path/to/schema_dump.sql"
            />
            <Button variant="outline" onClick={() => void handleBrowse()} disabled={dumping}>
              <FolderOpen className="h-3.5 w-3.5" /> Browse
            </Button>
          </div>
        </label>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-muted">
              Objects ({selected.size} / {tables.length} selected)
            </span>
            <div className="flex gap-1.5">
              <Button
                variant="ghost"
                size="xs"
                disabled={dumping}
                onClick={() => setSelected(new Set(tables.map((t) => t.name)))}
              >
                Select All
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={dumping}
                onClick={() => setSelected(new Set())}
              >
                Clear
              </Button>
            </div>
          </div>
          <div className="max-h-56 overflow-y-auto rounded border border-border p-1.5">
            {tables.length === 0 ? (
              <div className="py-6 text-center text-muted">No tables found in this schema.</div>
            ) : (
              tables.map((t) => (
                <label
                  key={t.name}
                  className="flex cursor-pointer items-center justify-between rounded px-2 py-1 hover:bg-surface-muted"
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={dumping}
                      checked={selected.has(t.name)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(t.name);
                        else next.delete(t.name);
                        setSelected(next);
                      }}
                    />
                    <span className="font-medium text-foreground">{t.name}</span>
                  </span>
                  <span className="text-[10px] uppercase text-muted">{t.kind}</span>
                </label>
              ))
            )}
          </div>
        </div>

        {progress && (
          <div className="space-y-1.5 rounded border border-border bg-background/60 p-2.5">
            <div className="flex items-center justify-between gap-2 font-medium">
              <span className="truncate">{progress.message ?? progress.status}</span>
              <span className="shrink-0 tabular-nums text-muted">
                {progress.rowsProcessed.toLocaleString()} rows •{" "}
                {formatBytes(progress.bytesProcessed)} • {progress.elapsedMs}ms
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
              <div
                className={`h-full transition-all ${
                  progress.status === "failed"
                    ? "bg-danger"
                    : progress.status === "completed"
                      ? "bg-success"
                      : "bg-primary"
                }`}
                style={{ width: progress.status === "completed" ? "100%" : "60%" }}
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
          {dumping ? (
            <Button variant="danger" onClick={() => void handleCancel()}>
              <Square className="h-3.5 w-3.5" /> Cancel Dump
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void handleDump()}>
                {dumping ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Start Streaming Dump
              </Button>
            </>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
