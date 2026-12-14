import { Code2, KeyRound, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Badge, Button, Input, Switch } from "../components/ui/primitives";
import {
  api,
  type ColumnDef,
  type TableAlterOp,
  type TableStructure,
} from "../lib/bindings";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

export function StructureTab({ tab }: { tab: WorkspaceTab }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const readOnly = session?.readOnly ?? false;
  const tableName = tab.table ?? "";

  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [ddl, setDdl] = useState<string>("");
  const [subTab, setSubTab] = useState<"columns" | "indexes" | "fks" | "ddl">("columns");
  const [pendingOps, setPendingOps] = useState<TableAlterOp[]>([]);
  const [previewSql, setPreviewSql] = useState<string[] | null>(null);
  const [applying, setApplying] = useState(false);

  // Quick Add Column form
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState("VARCHAR(255)");
  const [newColNullable, setNewColNullable] = useState(true);
  const [newColDefault, setNewColDefault] = useState("");

  const load = useCallback(async () => {
    if (!tableName) return;
    const [st, rawDdl] = await Promise.all([
      api.getTableStructure(tab.sessionId, tab.schema ?? null, tableName),
      api.getDdl(tab.sessionId, "table", tab.schema ?? null, tableName).catch(() => ""),
    ]);
    setStructure(st);
    setDdl(rawDdl);
  }, [tab.sessionId, tab.schema, tableName]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleQueueAddColumn = () => {
    if (!newColName.trim()) return;
    const col: ColumnDef = {
      name: newColName.trim(),
      dataType: newColType.trim() || "TEXT",
      nullable: newColNullable,
      defaultValue: newColDefault.trim() || null,
      isPrimaryKey: false,
      isAutoIncrement: false,
      comment: null,
      ordinalPosition: (structure?.columns.length ?? 0) + 1,
    };
    setPendingOps((prev) => [...prev, { op: "addColumn", column: col }]);
    setNewColName("");
    setNewColDefault("");
  };

  const handlePreviewAlter = async () => {
    const stmts = await api.previewAlterTable(tab.sessionId, {
      schema: tab.schema ?? null,
      table: tableName,
      operations: pendingOps,
    });
    setPreviewSql(stmts);
  };

  const handleApplyAlter = async () => {
    if (!previewSql) return;
    setApplying(true);
    try {
      await api.applyDdlStatements(tab.sessionId, previewSql);
      setPendingOps([]);
      setPreviewSql(null);
      setStatusMessage(`Applied DDL changes to ${tableName}`);
      await load();
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="flex h-full flex-col bg-background text-xs">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2">
        <div className="flex items-center gap-1.5">
          {(["columns", "indexes", "fks", "ddl"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setSubTab(k)}
              className={`rounded px-2.5 py-1 font-medium capitalize ${
                subTab === k
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted"
              }`}
            >
              {k === "fks" ? "Foreign Keys" : k === "ddl" ? "DDL" : k}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {pendingOps.length > 0 && (
            <>
              <Badge variant="staging">{pendingOps.length} pending DDL op(s)</Badge>
              <Button variant="ghost" size="xs" onClick={() => setPendingOps([])}>
                Clear
              </Button>
              <Button variant="primary" size="xs" onClick={handlePreviewAlter}>
                <Code2 className="h-3.5 w-3.5" />
                Preview ALTER TABLE
              </Button>
            </>
          )}
          <Button variant="outline" size="xs" onClick={() => void load()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-auto p-3">
        {subTab === "columns" && (
          <div className="space-y-4">
            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">#</th>
                  <th className="border-b border-border px-2.5 py-1.5">Column</th>
                  <th className="border-b border-border px-2.5 py-1.5">Data Type</th>
                  <th className="border-b border-border px-2.5 py-1.5">Nullable</th>
                  <th className="border-b border-border px-2.5 py-1.5">Default</th>
                  <th className="border-b border-border px-2.5 py-1.5">Key</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody className="font-mono">
                {structure?.columns.map((col) => (
                  <tr key={col.name} className="border-b border-border/60 hover:bg-surface-muted/40">
                    <td className="px-2.5 py-1.5 text-muted">{col.ordinalPosition}</td>
                    <td className="px-2.5 py-1.5 font-semibold text-foreground">{col.name}</td>
                    <td className="px-2.5 py-1.5 text-primary">{col.dataType}</td>
                    <td className="px-2.5 py-1.5">{col.nullable ? "YES" : "NO"}</td>
                    <td className="px-2.5 py-1.5 text-muted">{col.defaultValue ?? "—"}</td>
                    <td className="px-2.5 py-1.5">
                      {col.isPrimaryKey && (
                        <span className="inline-flex items-center gap-1 text-amber-500">
                          <KeyRound className="h-3 w-3" /> PK
                        </span>
                      )}
                    </td>
                    {!readOnly && (
                      <td className="px-2.5 py-1.5">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            setPendingOps((prev) => [
                              ...prev,
                              { op: "dropColumn", name: col.name },
                            ])
                          }
                          title="Queue DROP COLUMN"
                        >
                          <Trash2 className="h-3 w-3 text-danger" />
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>

            {!readOnly && (
              <div className="flex flex-wrap items-end gap-2 rounded border border-border bg-surface p-3">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">New Column Name</span>
                  <Input
                    value={newColName}
                    onChange={(e) => setNewColName(e.target.value)}
                    placeholder="created_at"
                    className="w-44 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Data Type</span>
                  <Input
                    value={newColType}
                    onChange={(e) => setNewColType(e.target.value)}
                    placeholder="VARCHAR(255)"
                    className="w-40 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Default</span>
                  <Input
                    value={newColDefault}
                    onChange={(e) => setNewColDefault(e.target.value)}
                    placeholder="NULL"
                    className="w-32 font-mono"
                  />
                </label>
                <div className="flex items-center gap-1.5 pb-1">
                  <Switch checked={newColNullable} onCheckedChange={setNewColNullable} />
                  <span className="text-[11px] text-muted">Nullable</span>
                </div>
                <Button variant="primary" size="sm" onClick={handleQueueAddColumn}>
                  <Plus className="h-3.5 w-3.5" />
                  Queue Add Column
                </Button>
              </div>
            )}
          </div>
        )}

        {subTab === "indexes" && (
          <table className="w-full border-collapse border border-border text-left">
            <thead className="bg-surface text-[11px] uppercase text-muted">
              <tr>
                <th className="border-b border-border px-2.5 py-1.5">Index Name</th>
                <th className="border-b border-border px-2.5 py-1.5">Columns</th>
                <th className="border-b border-border px-2.5 py-1.5">Unique</th>
                <th className="border-b border-border px-2.5 py-1.5">Type</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {structure?.indexes.map((idx) => (
                <tr key={idx.name} className="border-b border-border/60">
                  <td className="px-2.5 py-1.5 font-semibold">{idx.name}</td>
                  <td className="px-2.5 py-1.5">{idx.columns.join(", ") || "—"}</td>
                  <td className="px-2.5 py-1.5">{idx.isUnique ? "UNIQUE" : "NO"}</td>
                  <td className="px-2.5 py-1.5 text-muted">{idx.indexType ?? "BTREE"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {subTab === "fks" && (
          <table className="w-full border-collapse border border-border text-left">
            <thead className="bg-surface text-[11px] uppercase text-muted">
              <tr>
                <th className="border-b border-border px-2.5 py-1.5">Constraint</th>
                <th className="border-b border-border px-2.5 py-1.5">Columns</th>
                <th className="border-b border-border px-2.5 py-1.5">References</th>
                <th className="border-b border-border px-2.5 py-1.5">On Delete / Update</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {structure?.foreignKeys.map((fk) => (
                <tr key={fk.name} className="border-b border-border/60">
                  <td className="px-2.5 py-1.5 font-semibold">{fk.name}</td>
                  <td className="px-2.5 py-1.5">{fk.columns.join(", ")}</td>
                  <td className="px-2.5 py-1.5 text-primary">
                    {fk.refTable} ({fk.refColumns.join(", ")})
                  </td>
                  <td className="px-2.5 py-1.5 text-muted">
                    {fk.onDelete ?? "—"} / {fk.onUpdate ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {subTab === "ddl" && (
          <pre className="rounded border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
            {ddl || "-- DDL not available"}
          </pre>
        )}
      </div>

      <SqlPreviewModal
        open={Boolean(previewSql)}
        onOpenChange={(open) => {
          if (!open) setPreviewSql(null);
        }}
        title={`ALTER TABLE Preview — ${tableName}`}
        sql={previewSql ? previewSql.map((s) => `${s};`).join("\n") : ""}
        confirmLabel="Apply DDL Changes"
        loading={applying}
        onConfirm={handleApplyAlter}
      />
    </div>
  );
}
