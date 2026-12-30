import {
  Check,
  Code2,
  KeyRound,
  MessageSquareText,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Badge, Button, Input, Switch } from "../components/ui/primitives";
import { makeTableId } from "../diagram/adapter";
import {
  api,
  type ColumnDef,
  type TableAlterOp,
  type TableStructure,
} from "../lib/bindings";
import { errorText } from "../lib/format";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useDiagramStore } from "../stores/useDiagramStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";
import {
  describeAlterOp,
  engineSupportsComments,
  getEffectiveColumnComment,
  getEffectiveTableComment,
  normalizeComment,
  queueColumnCommentOp,
  queueTableCommentOp,
} from "./structureOps";

export function StructureTab({ tab }: { tab: WorkspaceTab }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);
  const readOnly = session?.readOnly ?? false;
  const supportsComments = engineSupportsComments(session?.engine);
  const canEditComments = !readOnly && supportsComments;
  const tableName = tab.table ?? "";

  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [ddl, setDdl] = useState<string>("");
  const [subTab, setSubTab] = useState<"columns" | "indexes" | "fks" | "ddl">("columns");
  const [pendingOps, setPendingOps] = useState<TableAlterOp[]>([]);
  const [previewSql, setPreviewSql] = useState<string[] | null>(null);
  const [applying, setApplying] = useState(false);

  // Inline column comment editor state
  const [editingColComment, setEditingColComment] = useState<string | null>(null);
  const [colCommentDraft, setColCommentDraft] = useState("");

  // Inline table comment editor state
  const [editingTableComment, setEditingTableComment] = useState(false);
  const [tableCommentDraft, setTableCommentDraft] = useState("");

  // Quick Add Column form
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState("VARCHAR(255)");
  const [newColNullable, setNewColNullable] = useState(true);
  const [newColDefault, setNewColDefault] = useState("");
  const [newColComment, setNewColComment] = useState("");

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
      comment: supportsComments ? normalizeComment(newColComment) : null,
      ordinalPosition: (structure?.columns.length ?? 0) + 1,
    };
    setPendingOps((prev) => [...prev, { op: "addColumn", column: col }]);
    setNewColName("");
    setNewColDefault("");
    setNewColComment("");
  };

  const beginEditColComment = (col: ColumnDef) => {
    if (!canEditComments) return;
    const { comment } = getEffectiveColumnComment(col, pendingOps);
    setEditingColComment(col.name);
    setColCommentDraft(comment ?? "");
  };

  const commitColComment = (col: ColumnDef) => {
    setPendingOps((prev) => queueColumnCommentOp(prev, col, colCommentDraft));
    setEditingColComment(null);
  };

  const revertColComment = (col: ColumnDef) => {
    setPendingOps((prev) => queueColumnCommentOp(prev, col, col.comment ?? null));
    if (editingColComment === col.name) {
      setEditingColComment(null);
    }
  };

  const beginEditTableComment = () => {
    if (!canEditComments) return;
    const { comment } = getEffectiveTableComment(structure?.comment, pendingOps);
    setTableCommentDraft(comment ?? "");
    setEditingTableComment(true);
  };

  const commitTableComment = () => {
    setPendingOps((prev) => queueTableCommentOp(prev, structure?.comment, tableCommentDraft));
    setEditingTableComment(false);
  };

  const revertTableComment = () => {
    setPendingOps((prev) =>
      queueTableCommentOp(prev, structure?.comment, structure?.comment ?? null),
    );
    setEditingTableComment(false);
  };

  const handlePreviewAlter = async () => {
    try {
      const stmts = await api.previewAlterTable(tab.sessionId, {
        schema: tab.schema ?? null,
        table: tableName,
        operations: pendingOps,
      });
      setPreviewSql(stmts);
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Failed to generate DDL preview",
        detail: errorText(err),
      });
    }
  };

  const handleApplyAlter = async () => {
    if (!previewSql) return;
    setApplying(true);
    try {
      await api.applyDdlStatements(tab.sessionId, previewSql);
      setPendingOps([]);
      setPreviewSql(null);
      setEditingColComment(null);
      setEditingTableComment(false);
      setStatusMessage(`Applied DDL changes to ${tableName}`);
      await load();

      // Sync any open ER Diagram tabs displaying this table so updated comments appear immediately.
      const tableId = makeTableId(structure?.schema ?? tab.schema ?? null, tableName);
      const diagramTabs = useWorkspaceStore
        .getState()
        .tabs.filter((t) => t.kind === "diagram" && t.sessionId === tab.sessionId);
      const diagramStore = useDiagramStore.getState();
      for (const dt of diagramTabs) {
        if (diagramStore.byTab[dt.id]?.structures[tableId]) {
          void diagramStore.refreshTables(dt.id, tab.sessionId, [tableId]);
        }
      }
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Failed to apply DDL changes to ${tableName}`,
        detail: errorText(err),
      });
    } finally {
      setApplying(false);
    }
  };

  const effectiveTableComment = getEffectiveTableComment(structure?.comment, pendingOps);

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

      {/* Pending DDL operations summary */}
      {pendingOps.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-surface-muted/40 px-3 py-1.5">
          <span className="text-[11px] font-medium text-muted">Staged:</span>
          {pendingOps.map((op, idx) => (
            <span
              key={`${op.op}-${idx}`}
              className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] text-foreground"
            >
              <span>{describeAlterOp(op)}</span>
              <button
                type="button"
                aria-label={`Remove ${describeAlterOp(op)}`}
                onClick={() =>
                  setPendingOps((prev) => prev.filter((_, itemIdx) => itemIdx !== idx))
                }
                className="rounded p-0.5 text-muted hover:bg-surface-muted hover:text-foreground"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Body */}
      <div className="flex-1 overflow-auto p-3">
        {subTab === "columns" && (
          <div className="space-y-4">
            {/* Table comment bar */}
            <div className="flex items-center gap-2 rounded border border-border bg-surface px-3 py-2">
              <MessageSquareText className="h-3.5 w-3.5 shrink-0 text-muted" />
              <span className="shrink-0 text-[11px] font-medium text-muted">Table Comment:</span>
              {editingTableComment ? (
                <div className="flex flex-1 items-center gap-1.5">
                  <Input
                    autoFocus
                    value={tableCommentDraft}
                    onChange={(e) => setTableCommentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitTableComment();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setEditingTableComment(false);
                      }
                    }}
                    placeholder="Enter table description (leave empty to clear)..."
                    className="h-6 flex-1"
                  />
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={commitTableComment}
                    title="Stage table comment"
                  >
                    <Check className="h-3 w-3" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setEditingTableComment(false)}
                    title="Cancel"
                  >
                    <X className="h-3 w-3" />
                  </Button>
                </div>
              ) : (
                <div className="flex flex-1 items-center justify-between gap-2 min-w-0">
                  <span
                    className={`truncate ${
                      effectiveTableComment.isPending
                        ? "font-medium text-amber-500"
                        : effectiveTableComment.comment
                          ? "text-foreground"
                          : "italic text-muted"
                    }`}
                    title={effectiveTableComment.comment ?? undefined}
                  >
                    {effectiveTableComment.comment ??
                      (canEditComments
                        ? "No table comment"
                        : supportsComments
                          ? "—"
                          : "Not natively supported by this engine")}
                  </span>
                  {canEditComments && (
                    <div className="flex shrink-0 items-center gap-1">
                      {effectiveTableComment.isPending && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={revertTableComment}
                          title="Revert staged table comment"
                        >
                          <RotateCcw className="h-3 w-3 text-amber-500" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={beginEditTableComment}
                        title="Edit table comment"
                      >
                        <Pencil className="h-3 w-3" />
                        Edit
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">#</th>
                  <th className="border-b border-border px-2.5 py-1.5">Column</th>
                  <th className="border-b border-border px-2.5 py-1.5">Data Type</th>
                  <th className="border-b border-border px-2.5 py-1.5">Nullable</th>
                  <th className="border-b border-border px-2.5 py-1.5">Default</th>
                  <th className="border-b border-border px-2.5 py-1.5">Key</th>
                  <th className="border-b border-border px-2.5 py-1.5">Comment</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {structure?.columns.map((col) => {
                  const { comment, isPending } = getEffectiveColumnComment(col, pendingOps);
                  const isEditingThis = editingColComment === col.name;

                  return (
                    <tr
                      key={col.name}
                      className="border-b border-border/60 hover:bg-surface-muted/40"
                    >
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
                      <td className="max-w-xs px-2.5 py-1.5">
                        {isEditingThis ? (
                          <div className="flex items-center gap-1">
                            <Input
                              autoFocus
                              value={colCommentDraft}
                              onChange={(e) => setColCommentDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitColComment(col);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingColComment(null);
                                }
                              }}
                              placeholder="Column comment (empty clears)"
                              className="h-6 min-w-40 flex-1"
                            />
                            <Button
                              variant="primary"
                              size="xs"
                              onClick={() => commitColComment(col)}
                              title="Stage column comment"
                            >
                              <Check className="h-3 w-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditingColComment(null)}
                              title="Cancel"
                            >
                              <X className="h-3 w-3" />
                            </Button>
                          </div>
                        ) : (
                          <div className="group flex items-center justify-between gap-1.5">
                            <button
                              type="button"
                              disabled={!canEditComments}
                              onClick={() => beginEditColComment(col)}
                              title={
                                comment
                                  ? `${comment}${canEditComments ? " — click to edit" : ""}`
                                  : canEditComments
                                    ? "Click to add comment"
                                    : supportsComments
                                      ? undefined
                                      : "This engine does not natively support column comments"
                              }
                              className={`truncate text-left ${
                                isPending
                                  ? "font-medium text-amber-500"
                                  : comment
                                    ? "text-foreground/90"
                                    : "text-muted"
                              } ${canEditComments ? "cursor-pointer hover:text-primary" : "cursor-default"}`}
                            >
                              {comment ?? (isPending ? "(cleared)" : "—")}
                            </button>
                            {canEditComments && (
                              <span className="flex shrink-0 items-center gap-0.5">
                                {isPending && (
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => revertColComment(col)}
                                    title="Revert staged comment"
                                  >
                                    <RotateCcw className="h-3 w-3 text-amber-500" />
                                  </Button>
                                )}
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => beginEditColComment(col)}
                                  title="Edit column comment"
                                  className="opacity-0 group-hover:opacity-100 focus:opacity-100"
                                >
                                  <Pencil className="h-3 w-3 text-muted" />
                                </Button>
                              </span>
                            )}
                          </div>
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
                  );
                })}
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
                    className="w-40"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Data Type</span>
                  <Input
                    value={newColType}
                    onChange={(e) => setNewColType(e.target.value)}
                    placeholder="VARCHAR(255)"
                    className="w-36"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Default</span>
                  <Input
                    value={newColDefault}
                    onChange={(e) => setNewColDefault(e.target.value)}
                    placeholder="NULL"
                    className="w-28"
                  />
                </label>
                <label
                  className="space-y-1"
                  title={
                    supportsComments
                      ? "Optional column comment"
                      : "This engine does not natively support column comments"
                  }
                >
                  <span className="text-[11px] font-medium text-muted">Comment</span>
                  <Input
                    value={newColComment}
                    onChange={(e) => setNewColComment(e.target.value)}
                    placeholder={supportsComments ? "Column description" : "Unsupported"}
                    disabled={!supportsComments}
                    className="w-48"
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
            <tbody>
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
            <tbody>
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
