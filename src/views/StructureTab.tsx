import {
  Check,
  Code2,
  Copy,
  FileCode2,
  KeyRound,
  Layers,
  MessageSquareText,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Table2,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Badge, Button, Input, Select, Switch } from "../components/ui/primitives";
import { makeTableId } from "../diagram/adapter";
import {
  api,
  type ColumnDef,
  type TableAlterOp,
  type TableStructure,
} from "../lib/bindings";
import { errorText } from "../lib/format";
import { DATA_TYPES_BY_ENGINE } from "../lib/sqlHelpers";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useDiagramStore } from "../stores/useDiagramStore";
import { useSchemaStore } from "../stores/useSchemaStore";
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

interface ColumnEditDraft {
  originalName: string;
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
  isAutoIncrement: boolean;
  comment: string;
}

const FK_ACTIONS = ["", "CASCADE", "SET NULL", "RESTRICT", "NO ACTION"];

export function StructureTab({ tab }: { tab: WorkspaceTab }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const schemaMeta = useSchemaStore((s) => s.bySession[tab.sessionId]);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const renameTableTabs = useWorkspaceStore((s) => s.renameTableTabs);
  const setTabDirty = useWorkspaceStore((s) => s.setTabDirty);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const datalistIdPrefix = useId();
  const colNamesListId = `${datalistIdPrefix}-col-names`;
  const refTablesListId = `${datalistIdPrefix}-ref-tables`;

  const engine = session?.engine ?? "postgres";
  const environment = session?.environment ?? "dev";
  const readOnly = session?.readOnly ?? false;
  const supportsComments = engineSupportsComments(engine);
  const canEditComments = !readOnly && supportsComments;
  const tableName = tab.table ?? "";
  const suggestedTypes = DATA_TYPES_BY_ENGINE[engine] ?? DATA_TYPES_BY_ENGINE.postgres;

  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [ddl, setDdl] = useState<string>("");
  const [subTab, setSubTab] = useState<
    "columns" | "pk" | "indexes" | "fks" | "unique" | "triggers" | "partitions" | "ddl"
  >("columns");
  const [pendingOps, setPendingOps] = useState<TableAlterOp[]>([]);
  const [previewSql, setPreviewSql] = useState<string[] | null>(null);
  const [applying, setApplying] = useState(false);

  // Rename Table inline state
  const [renamingTable, setRenamingTable] = useState(false);
  const [renameTableDraft, setRenameTableDraft] = useState(tableName);

  // Full inline column editor state (Name, DataType, Nullable, Default, AI, Comment)
  const [editingCol, setEditingCol] = useState<ColumnEditDraft | null>(null);

  // Inline column comment quick editor state
  const [editingColComment, setEditingColComment] = useState<string | null>(null);
  const [colCommentDraft, setColCommentDraft] = useState("");

  // Inline table comment editor state
  const [editingTableComment, setEditingTableComment] = useState(false);
  const [tableCommentDraft, setTableCommentDraft] = useState("");

  // Quick Add Column form
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState(
    engine === "sqlite" ? "TEXT" : engine === "oracle" ? "VARCHAR2(255)" : "VARCHAR(255)",
  );
  const [newColNullable, setNewColNullable] = useState(true);
  const [newColAutoInc, setNewColAutoInc] = useState(false);
  const [newColDefault, setNewColDefault] = useState("");
  const [newColComment, setNewColComment] = useState("");

  // Primary Key editor state
  const [pkNameDraft, setPkNameDraft] = useState("");
  const [pkColsDraft, setPkColsDraft] = useState<string[]>([]);

  // Add Index form
  const [newIdxName, setNewIdxName] = useState("");
  const [newIdxCols, setNewIdxCols] = useState("");
  const [newIdxUnique, setNewIdxUnique] = useState(false);

  // Add Foreign Key form
  const [newFkName, setNewFkName] = useState("");
  const [newFkCols, setNewFkCols] = useState("");
  const [newFkRefTable, setNewFkRefTable] = useState("");
  const [newFkRefCols, setNewFkRefCols] = useState("id");
  const [newFkOnDelete, setNewFkOnDelete] = useState("");
  const [newFkOnUpdate, setNewFkOnUpdate] = useState("");

  // Add Unique Constraint form
  const [newUqName, setNewUqName] = useState("");
  const [newUqCols, setNewUqCols] = useState("");

  const load = useCallback(async () => {
    if (!tableName) return;
    try {
      const [st, rawDdl] = await Promise.all([
        api.getTableStructure(tab.sessionId, tab.schema ?? null, tableName),
        api.getDdl(tab.sessionId, "table", tab.schema ?? null, tableName).catch(() => ""),
      ]);
      setStructure(st);
      setDdl(rawDdl);
      setRenameTableDraft(st.name);
      setPkNameDraft(st.primaryKey?.name ?? `${st.name}_pkey`);
      setPkColsDraft(
        st.primaryKey?.columns ??
          st.columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
      );
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Failed to load structure for ${tableName}`,
        detail: errorText(err),
      });
    }
  }, [tab.sessionId, tab.schema, tableName, pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setTabDirty(tab.id, pendingOps.length > 0);
  }, [tab.id, pendingOps.length, setTabDirty]);

  const knownTables = useMemo(() => schemaMeta?.cache?.tables ?? [], [schemaMeta]);

  // Effective PK columns taking pending setPrimaryKey / dropPrimaryKey ops into account
  const effectivePkCols = useMemo(() => {
    let cols =
      structure?.primaryKey?.columns ??
      structure?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ??
      [];
    for (const op of pendingOps) {
      if (op.op === "dropPrimaryKey") cols = [];
      else if (op.op === "setPrimaryKey") cols = op.columns;
    }
    return cols;
  }, [structure, pendingOps]);

  const stagePrimaryKeyChange = (nextCols: string[], nextPkName?: string) => {
    const existingPk = structure?.primaryKey;
    const hadPk =
      Boolean(existingPk && existingPk.columns.length > 0) ||
      Boolean(structure?.columns.some((c) => c.isPrimaryKey));
    const originalCols =
      existingPk?.columns ??
      structure?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ??
      [];

    setPendingOps((prev) => {
      const cleaned = prev.filter(
        (op) => op.op !== "dropPrimaryKey" && op.op !== "setPrimaryKey",
      );
      if (
        nextCols.length === originalCols.length &&
        nextCols.every((c, idx) => c === originalCols[idx])
      ) {
        return cleaned;
      }
      const next: TableAlterOp[] = [...cleaned];
      if (hadPk) {
        next.push({
          op: "dropPrimaryKey",
          name: existingPk?.name ?? `${tableName}_pkey`,
        });
      }
      if (nextCols.length > 0) {
        next.push({
          op: "setPrimaryKey",
          name: (nextPkName ?? pkNameDraft).trim() || `${tableName}_pkey`,
          columns: nextCols,
        });
      }
      return next;
    });
    setPkColsDraft(nextCols);
  };

  const toggleColumnPrimaryKey = (colName: string) => {
    if (readOnly) return;
    const next = effectivePkCols.includes(colName)
      ? effectivePkCols.filter((c) => c !== colName)
      : [...effectivePkCols, colName];
    stagePrimaryKeyChange(next);
  };

  const handleQueueAddColumn = () => {
    if (!newColName.trim()) return;
    const col: ColumnDef = {
      name: newColName.trim(),
      dataType: newColType.trim() || "TEXT",
      nullable: newColNullable,
      defaultValue: newColDefault.trim() || null,
      isPrimaryKey: false,
      isAutoIncrement: newColAutoInc,
      comment: supportsComments ? normalizeComment(newColComment) : null,
      ordinalPosition: (structure?.columns.length ?? 0) + 1,
    };
    setPendingOps((prev) => [...prev, { op: "addColumn", column: col }]);
    setNewColName("");
    setNewColDefault("");
    setNewColAutoInc(false);
    setNewColComment("");
  };

  const beginEditColumn = (col: ColumnDef) => {
    if (readOnly) return;
    const { comment } = getEffectiveColumnComment(col, pendingOps);
    setEditingCol({
      originalName: col.name,
      name: col.name,
      dataType: col.dataType,
      nullable: col.nullable,
      defaultValue: col.defaultValue ?? "",
      isAutoIncrement: col.isAutoIncrement,
      comment: comment ?? "",
    });
  };

  const commitEditColumn = (col: ColumnDef) => {
    if (!editingCol) return;
    const nextName = editingCol.name.trim() || col.name;
    const nextType = editingCol.dataType.trim() || col.dataType;
    const nextDefault = editingCol.defaultValue.trim() || null;
    const nextComment = supportsComments ? normalizeComment(editingCol.comment) : col.comment ?? null;

    setPendingOps((prev) => {
      let next = [...prev];
      if (nextName !== col.name) {
        next = next.filter((op) => !(op.op === "renameColumn" && op.old_name === col.name));
        next.push({ op: "renameColumn", old_name: col.name, new_name: nextName });
      }
      const defChanged =
        nextType !== col.dataType ||
        editingCol.nullable !== col.nullable ||
        nextDefault !== (col.defaultValue ?? null) ||
        editingCol.isAutoIncrement !== col.isAutoIncrement;
      if (defChanged) {
        next = next.filter((op) => !(op.op === "alterColumn" && op.column.name === nextName));
        next.push({
          op: "alterColumn",
          column: {
            ...col,
            name: nextName,
            dataType: nextType,
            nullable: editingCol.nullable,
            defaultValue: nextDefault,
            isAutoIncrement: editingCol.isAutoIncrement,
            comment: nextComment,
          },
        });
      } else if (supportsComments && nextComment !== normalizeComment(col.comment)) {
        next = queueColumnCommentOp(next, { ...col, name: nextName }, nextComment);
      }
      return next;
    });
    setEditingCol(null);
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

  const handleQueueAddIndex = () => {
    const name = newIdxName.trim();
    const cols = newIdxCols
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    if (!name || cols.length === 0) return;
    setPendingOps((prev) => [
      ...prev,
      {
        op: "addIndex",
        index: {
          name,
          columns: cols,
          isUnique: newIdxUnique,
          isPrimary: false,
          indexType: null,
        },
      },
    ]);
    setNewIdxName("");
    setNewIdxCols("");
    setNewIdxUnique(false);
  };

  const handleQueueAddFk = () => {
    const name = newFkName.trim();
    const cols = newFkCols
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    const refTable = newFkRefTable.trim();
    const refCols = newFkRefCols
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    if (!name || cols.length === 0 || !refTable || refCols.length === 0) return;
    setPendingOps((prev) => [
      ...prev,
      {
        op: "addForeignKey",
        fk: {
          name,
          columns: cols,
          refSchema: tab.schema ?? null,
          refTable,
          refColumns: refCols,
          onDelete: newFkOnDelete || null,
          onUpdate: newFkOnUpdate || null,
        },
      },
    ]);
    setNewFkName("");
    setNewFkCols("");
    setNewFkRefTable("");
    setNewFkRefCols("id");
    setNewFkOnDelete("");
    setNewFkOnUpdate("");
  };

  const handleQueueAddUnique = () => {
    const name = newUqName.trim();
    const cols = newUqCols
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    if (!name || cols.length === 0) return;
    setPendingOps((prev) => [
      ...prev,
      {
        op: "addUniqueConstraint",
        constraint: { name, columns: cols },
      },
    ]);
    setNewUqName("");
    setNewUqCols("");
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

  const handleApplyAlter = async (confirmedProd = false) => {
    if (!previewSql) return;
    if (environment === "prod" && !confirmedProd) {
      requestDangerConfirm({
        title: `Apply DDL changes to Production table "${tableName}"?`,
        environment,
        requireTypeObject: tableName,
        warnings: [
          {
            kind: "ALTER_TABLE",
            line: 1,
            reason: `This will run ${previewSql.length} DDL statement(s) on Production table "${tableName}".`,
            statementPreview: previewSql.join(";\n").slice(0, 240),
            targetObject: tableName,
          },
        ],
        onConfirm: () => {
          void handleApplyAlter(true);
        },
      });
      return;
    }
    setApplying(true);
    try {
      const renamedOp = pendingOps.find((op) => op.op === "renameTable");
      await api.applyDdlStatements(tab.sessionId, previewSql, confirmedProd);
      setPendingOps([]);
      setPreviewSql(null);
      setEditingCol(null);
      setEditingColComment(null);
      setEditingTableComment(false);
      setRenamingTable(false);
      setStatusMessage(`Applied DDL changes to ${tableName}`);
      pushToast({ kind: "success", title: `Applied DDL changes to ${tableName}` });

      if (renamedOp && renamedOp.op === "renameTable") {
        renameTableTabs(tab.sessionId, tab.schema ?? null, tableName, renamedOp.new_name);
        await loadSessionMetadata(tab.sessionId, true);
      } else {
        await load();
        void loadSessionMetadata(tab.sessionId, true);
      }

      // Sync open ER Diagram tabs displaying this table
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

  const partitions = structure?.partitions ?? [];
  const partitionParent = structure?.partitionParent ?? null;
  const hasPartitionInfo =
    partitions.length > 0 || Boolean(partitionParent) || Boolean(structure?.partitionStrategy);

  const subTabs: { id: typeof subTab; label: string }[] = [
    { id: "columns", label: `Columns (${structure?.columns.length ?? 0})` },
    { id: "pk", label: `Primary Key (${effectivePkCols.length})` },
    { id: "indexes", label: `Indexes (${structure?.indexes.length ?? 0})` },
    { id: "fks", label: `Foreign Keys (${structure?.foreignKeys.length ?? 0})` },
    { id: "unique", label: `Unique (${structure?.uniqueConstraints.length ?? 0})` },
    { id: "triggers", label: `Triggers (${structure?.triggers.length ?? 0})` },
    ...(hasPartitionInfo
      ? [
          {
            id: "partitions" as const,
            label: partitionParent
              ? "Partitions (Child)"
              : `Partitions (${partitions.length})`,
          },
        ]
      : []),
    { id: "ddl", label: "DDL" },
  ];

  return (
    <div className="flex h-full flex-col bg-background text-xs">
      <datalist id="structure-data-types">
        {suggestedTypes.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {subTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubTab(item.id)}
              className={`rounded px-2.5 py-1 font-medium ${
                subTab === item.id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          {!readOnly &&
            (renamingTable ? (
              <div className="flex items-center gap-1">
                <Input
                  autoFocus
                  value={renameTableDraft}
                  onChange={(e) => setRenameTableDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && renameTableDraft.trim() && renameTableDraft.trim() !== tableName) {
                      setPendingOps((prev) => [
                        ...prev.filter((op) => op.op !== "renameTable"),
                        { op: "renameTable", new_name: renameTableDraft.trim() },
                      ]);
                      setRenamingTable(false);
                    } else if (e.key === "Escape") {
                      setRenamingTable(false);
                    }
                  }}
                  className="h-6 w-40"
                />
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    if (renameTableDraft.trim() && renameTableDraft.trim() !== tableName) {
                      setPendingOps((prev) => [
                        ...prev.filter((op) => op.op !== "renameTable"),
                        { op: "renameTable", new_name: renameTableDraft.trim() },
                      ]);
                    }
                    setRenamingTable(false);
                  }}
                >
                  <Check className="h-3 w-3" />
                </Button>
                <Button variant="ghost" size="xs" onClick={() => setRenamingTable(false)}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setRenameTableDraft(tableName);
                  setRenamingTable(true);
                }}
                title="Stage RENAME TABLE"
              >
                <Pencil className="h-3 w-3" /> Rename
              </Button>
            ))}

          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              openTableTab({
                sessionId: tab.sessionId,
                connectionId: tab.connectionId,
                schema: tab.schema ?? null,
                table: tableName,
              })
            }
            title="Open Table Data"
          >
            <Table2 className="h-3.5 w-3.5" /> Data
          </Button>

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
                  <Button variant="primary" size="xs" onClick={commitTableComment}>
                    <Check className="h-3 w-3" />
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => setEditingTableComment(false)}>
                    <X className="h-3 w-3" />
                  </Button>
                </div>
              ) : (
                <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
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
                  <th className="border-b border-border px-2.5 py-1.5">Primary Key</th>
                  <th className="border-b border-border px-2.5 py-1.5">Comment</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {structure?.columns.map((col) => {
                  const { comment, isPending } = getEffectiveColumnComment(col, pendingOps);
                  const isEditingThisComment = editingColComment === col.name;
                  const isEditingRow = editingCol?.originalName === col.name;
                  const isEffectivePk = effectivePkCols.includes(col.name);

                  if (isEditingRow && editingCol) {
                    return (
                      <tr key={col.name} className="border-b border-border/60 bg-primary/5">
                        <td className="px-2 py-1 text-muted">{col.ordinalPosition}</td>
                        <td className="px-2 py-1">
                          <Input
                            value={editingCol.name}
                            onChange={(e) =>
                              setEditingCol({ ...editingCol, name: e.target.value })
                            }
                            className="h-6 w-36"
                          />
                        </td>
                        <td className="px-2 py-1">
                          <Input
                            value={editingCol.dataType}
                            list="structure-data-types"
                            onChange={(e) =>
                              setEditingCol({ ...editingCol, dataType: e.target.value })
                            }
                            className="h-6 w-36"
                          />
                        </td>
                        <td className="px-2 py-1">
                          <Switch
                            checked={editingCol.nullable}
                            onCheckedChange={(checked) =>
                              setEditingCol({ ...editingCol, nullable: checked })
                            }
                          />
                        </td>
                        <td className="px-2 py-1">
                          <Input
                            value={editingCol.defaultValue}
                            onChange={(e) =>
                              setEditingCol({ ...editingCol, defaultValue: e.target.value })
                            }
                            placeholder="NULL"
                            className="h-6 w-28"
                          />
                        </td>
                        <td className="px-2 py-1">
                          <label className="flex items-center gap-1 text-[11px]">
                            <input
                              type="checkbox"
                              checked={editingCol.isAutoIncrement}
                              onChange={(e) =>
                                setEditingCol({
                                  ...editingCol,
                                  isAutoIncrement: e.target.checked,
                                })
                              }
                            />
                            AutoInc
                          </label>
                        </td>
                        <td className="px-2 py-1">
                          <Input
                            value={editingCol.comment}
                            disabled={!supportsComments}
                            onChange={(e) =>
                              setEditingCol({ ...editingCol, comment: e.target.value })
                            }
                            className="h-6 w-36"
                          />
                        </td>
                        <td className="px-2 py-1">
                          <div className="flex items-center gap-1">
                            <Button
                              variant="primary"
                              size="xs"
                              onClick={() => commitEditColumn(col)}
                              title="Stage column changes"
                            >
                              <Check className="h-3 w-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditingCol(null)}
                              title="Cancel"
                            >
                              <X className="h-3 w-3" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  return (
                    <tr
                      key={col.name}
                      className="border-b border-border/60 hover:bg-surface-muted/40"
                    >
                      <td className="px-2.5 py-1.5 text-muted">{col.ordinalPosition}</td>
                      <td className="px-2.5 py-1.5 font-semibold text-foreground">{col.name}</td>
                      <td className="px-2.5 py-1.5 text-primary">
                        {col.dataType}
                        {col.isAutoIncrement && (
                          <span className="ml-1 rounded bg-surface-muted px-1 text-[10px] text-muted">
                            AI
                          </span>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5">{col.nullable ? "YES" : "NO"}</td>
                      <td className="px-2.5 py-1.5 text-muted">{col.defaultValue ?? "—"}</td>
                      <td className="px-2.5 py-1.5">
                        <button
                          type="button"
                          disabled={readOnly}
                          onClick={() => toggleColumnPrimaryKey(col.name)}
                          title={
                            readOnly
                              ? undefined
                              : isEffectivePk
                                ? "Click to remove from Primary Key"
                                : "Click to add to Primary Key"
                          }
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                            isEffectivePk
                              ? "bg-amber-500/15 font-semibold text-amber-600 dark:text-amber-400"
                              : readOnly
                                ? "text-muted"
                                : "text-muted hover:bg-surface-muted hover:text-foreground"
                          }`}
                        >
                          <KeyRound className="h-3 w-3" />
                          {isEffectivePk ? "PK" : readOnly ? "—" : "Set PK"}
                        </button>
                      </td>
                      <td className="max-w-xs px-2.5 py-1.5">
                        {isEditingThisComment ? (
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
                            >
                              <Check className="h-3 w-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditingColComment(null)}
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
                                  >
                                    <RotateCcw className="h-3 w-3 text-amber-500" />
                                  </Button>
                                )}
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => beginEditColComment(col)}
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
                          <div className="flex items-center gap-0.5">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => beginEditColumn(col)}
                              title="Edit column definition (rename / type / nullable / default)"
                            >
                              <Pencil className="h-3 w-3 text-primary" />
                            </Button>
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
                          </div>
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
                    list="structure-data-types"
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
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Comment</span>
                  <Input
                    value={newColComment}
                    onChange={(e) => setNewColComment(e.target.value)}
                    placeholder={supportsComments ? "Column description" : "Unsupported"}
                    disabled={!supportsComments}
                    className="w-40"
                  />
                </label>
                <div className="flex items-center gap-1.5 pb-1">
                  <Switch checked={newColNullable} onCheckedChange={setNewColNullable} />
                  <span className="text-[11px] text-muted">Nullable</span>
                </div>
                <div className="flex items-center gap-1.5 pb-1">
                  <Switch checked={newColAutoInc} onCheckedChange={setNewColAutoInc} />
                  <span className="text-[11px] text-muted">AutoInc</span>
                </div>
                <Button variant="primary" size="sm" onClick={handleQueueAddColumn}>
                  <Plus className="h-3.5 w-3.5" />
                  Queue Add Column
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Primary Key Editor Tab */}
        {subTab === "pk" && (
          <div className="max-w-2xl space-y-4">
            <div className="rounded border border-border bg-surface p-3 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-semibold text-foreground">Primary Key Definition</h3>
                  <p className="text-[11px] text-muted">
                    Select one or more columns (in key order) to define or update the table&apos;s Primary Key.
                  </p>
                </div>
                {!readOnly && effectivePkCols.length > 0 && (
                  <Button
                    variant="danger"
                    size="xs"
                    onClick={() => stagePrimaryKeyChange([])}
                  >
                    <Trash2 className="h-3 w-3" /> Drop Primary Key
                  </Button>
                )}
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-muted">Constraint Name</span>
                <Input
                  value={pkNameDraft}
                  disabled={readOnly || engine === "mySql"}
                  onChange={(e) => setPkNameDraft(e.target.value)}
                  placeholder={`${tableName}_pkey`}
                  className="max-w-sm"
                />
              </label>

              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-muted">
                  Columns in Primary Key ({pkColsDraft.length} selected)
                </span>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {(structure?.columns ?? []).map((col) => {
                    const orderIdx = pkColsDraft.indexOf(col.name);
                    const checked = orderIdx >= 0;
                    return (
                      <label
                        key={col.name}
                        className={`flex cursor-pointer items-center justify-between rounded border px-2.5 py-1.5 ${
                          checked
                            ? "border-amber-500/60 bg-amber-500/10 text-foreground"
                            : "border-border bg-background text-muted hover:bg-surface-muted"
                        }`}
                      >
                        <span className="flex items-center gap-1.5 truncate">
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...pkColsDraft, col.name]
                                : pkColsDraft.filter((c) => c !== col.name);
                              setPkColsDraft(next);
                            }}
                          />
                          <span className="truncate font-medium">{col.name}</span>
                        </span>
                        {checked && (
                          <Badge variant="staging">#{orderIdx + 1}</Badge>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>

              {!readOnly && (
                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() => stagePrimaryKeyChange(pkColsDraft, pkNameDraft)}
                  >
                    <KeyRound className="h-3.5 w-3.5" /> Stage Primary Key Change
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Indexes Tab */}
        {subTab === "indexes" && (
          <div className="space-y-4">
            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">Index Name</th>
                  <th className="border-b border-border px-2.5 py-1.5">Columns</th>
                  <th className="border-b border-border px-2.5 py-1.5">Unique</th>
                  <th className="border-b border-border px-2.5 py-1.5">Type</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {structure?.indexes.map((idx) => (
                  <tr key={idx.name} className="border-b border-border/60">
                    <td className="px-2.5 py-1.5 font-semibold">
                      {idx.name}
                      {idx.isPrimary && (
                        <Badge variant="staging" className="ml-1.5">
                          PK
                        </Badge>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5">{idx.columns.join(", ") || "—"}</td>
                    <td className="px-2.5 py-1.5">{idx.isUnique ? "UNIQUE" : "NO"}</td>
                    <td className="px-2.5 py-1.5 text-muted">{idx.indexType ?? "BTREE"}</td>
                    {!readOnly && (
                      <td className="px-2.5 py-1.5">
                        {!idx.isPrimary && (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              setPendingOps((prev) => [...prev, { op: "dropIndex", name: idx.name }])
                            }
                            title="Queue DROP INDEX"
                          >
                            <Trash2 className="h-3 w-3 text-danger" />
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>

            {!readOnly && (
              <div className="flex flex-wrap items-end gap-2 rounded border border-border bg-surface p-3">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Index Name</span>
                  <Input
                    value={newIdxName}
                    onChange={(e) => setNewIdxName(e.target.value)}
                    placeholder={`idx_${tableName}_col`}
                    className="w-44"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">
                    Columns (comma-separated)
                  </span>
                  <Input
                    value={newIdxCols}
                    list={colNamesListId}
                    onChange={(e) => setNewIdxCols(e.target.value)}
                    placeholder="col1, col2"
                    className="w-56"
                  />
                </label>
                <div className="flex items-center gap-1.5 pb-1">
                  <Switch checked={newIdxUnique} onCheckedChange={setNewIdxUnique} />
                  <span className="text-[11px] text-muted">Unique</span>
                </div>
                <Button variant="primary" size="sm" onClick={handleQueueAddIndex}>
                  <Plus className="h-3.5 w-3.5" /> Queue Add Index
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Foreign Keys Tab */}
        {subTab === "fks" && (
          <div className="space-y-4">
            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">Constraint</th>
                  <th className="border-b border-border px-2.5 py-1.5">Columns</th>
                  <th className="border-b border-border px-2.5 py-1.5">References</th>
                  <th className="border-b border-border px-2.5 py-1.5">On Delete / Update</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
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
                    {!readOnly && (
                      <td className="px-2.5 py-1.5">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            setPendingOps((prev) => [
                              ...prev,
                              { op: "dropForeignKey", name: fk.name },
                            ])
                          }
                          title="Queue DROP FOREIGN KEY"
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
                  <span className="text-[11px] font-medium text-muted">Constraint Name</span>
                  <Input
                    value={newFkName}
                    onChange={(e) => setNewFkName(e.target.value)}
                    placeholder={`fk_${tableName}_ref`}
                    className="w-40"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Local Column(s)</span>
                  <Input
                    value={newFkCols}
                    list={colNamesListId}
                    onChange={(e) => setNewFkCols(e.target.value)}
                    placeholder="user_id"
                    className="w-36"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Ref Table</span>
                  <Input
                    value={newFkRefTable}
                    list={refTablesListId}
                    onChange={(e) => setNewFkRefTable(e.target.value)}
                    placeholder="users"
                    className="w-36"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Ref Column(s)</span>
                  <Input
                    value={newFkRefCols}
                    onChange={(e) => setNewFkRefCols(e.target.value)}
                    placeholder="id"
                    className="w-28"
                  />
                </label>
                <div className="w-32 space-y-1">
                  <span className="block text-[11px] font-medium text-muted">On Delete</span>
                  <Select
                    size="xs"
                    aria-label="On Delete"
                    value={newFkOnDelete || "__none__"}
                    onValueChange={(v) => setNewFkOnDelete(v === "__none__" ? "" : v)}
                    options={FK_ACTIONS.map((a) => ({
                      value: a || "__none__",
                      label: a || "(default)",
                    }))}
                  />
                </div>
                <div className="w-32 space-y-1">
                  <span className="block text-[11px] font-medium text-muted">On Update</span>
                  <Select
                    size="xs"
                    aria-label="On Update"
                    value={newFkOnUpdate || "__none__"}
                    onValueChange={(v) => setNewFkOnUpdate(v === "__none__" ? "" : v)}
                    options={FK_ACTIONS.map((a) => ({
                      value: a || "__none__",
                      label: a || "(default)",
                    }))}
                  />
                </div>
                <Button variant="primary" size="sm" onClick={handleQueueAddFk}>
                  <Plus className="h-3.5 w-3.5" /> Queue Add FK
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Unique Constraints Tab */}
        {subTab === "unique" && (
          <div className="space-y-4">
            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">Constraint Name</th>
                  <th className="border-b border-border px-2.5 py-1.5">Columns</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {(structure?.uniqueConstraints ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={readOnly ? 2 : 3} className="px-3 py-6 text-center text-muted">
                      No unique constraints found on this table.
                    </td>
                  </tr>
                ) : (
                  structure?.uniqueConstraints.map((uq) => (
                    <tr key={uq.name} className="border-b border-border/60">
                      <td className="px-2.5 py-1.5 font-semibold">{uq.name}</td>
                      <td className="px-2.5 py-1.5">{uq.columns.join(", ")}</td>
                      {!readOnly && (
                        <td className="px-2.5 py-1.5">
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              setPendingOps((prev) => [
                                ...prev,
                                { op: "dropUniqueConstraint", name: uq.name },
                              ])
                            }
                            title="Queue DROP UNIQUE"
                          >
                            <Trash2 className="h-3 w-3 text-danger" />
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>

            {!readOnly && (
              <div className="flex flex-wrap items-end gap-2 rounded border border-border bg-surface p-3">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Constraint Name</span>
                  <Input
                    value={newUqName}
                    onChange={(e) => setNewUqName(e.target.value)}
                    placeholder={`uq_${tableName}_email`}
                    className="w-44"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">
                    Columns (comma-separated)
                  </span>
                  <Input
                    value={newUqCols}
                    list={colNamesListId}
                    onChange={(e) => setNewUqCols(e.target.value)}
                    placeholder="email"
                    className="w-56"
                  />
                </label>
                <Button variant="primary" size="sm" onClick={handleQueueAddUnique}>
                  <Plus className="h-3.5 w-3.5" /> Queue Add Unique
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Triggers Tab */}
        {subTab === "triggers" && (
          <div className="space-y-2">
            {(structure?.triggers ?? []).length === 0 ? (
              <div className="rounded border border-dashed border-border py-8 text-center text-muted">
                No triggers defined on this table.
              </div>
            ) : (
              structure?.triggers.map((tr) => (
                <div
                  key={tr.name}
                  className="rounded border border-border bg-surface p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold text-foreground">
                      <Zap className="h-3.5 w-3.5 text-amber-500" />
                      {tr.name}
                    </span>
                    <Badge variant="dev">
                      {tr.timing} {tr.event}
                    </Badge>
                  </div>
                  {tr.definition && (
                    <pre className="overflow-auto rounded bg-background p-2 text-[11px] text-foreground/90">
                      {tr.definition}
                    </pre>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {/* Partitions Tab */}
        {subTab === "partitions" && (
          <div className="space-y-4">
            {partitionParent && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-amber-500" />
                    <span className="font-semibold text-foreground">
                      Parent Partitioned Table
                    </span>
                    <Badge variant="staging">Child Partition</Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        openTableTab({
                          sessionId: tab.sessionId,
                          connectionId: tab.connectionId,
                          schema: partitionParent.schema ?? tab.schema ?? null,
                          table: partitionParent.name,
                        })
                      }
                    >
                      <Table2 className="h-3.5 w-3.5" /> Open Parent Data
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      onClick={() =>
                        openStructureTab({
                          sessionId: tab.sessionId,
                          connectionId: tab.connectionId,
                          schema: partitionParent.schema ?? tab.schema ?? null,
                          table: partitionParent.name,
                        })
                      }
                    >
                      <Layers className="h-3.5 w-3.5" /> Open Parent Structure
                    </Button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 pt-1 text-[11px] sm:grid-cols-3">
                  <div>
                    <span className="text-muted">Parent Table: </span>
                    <span className="font-semibold text-foreground">
                      {partitionParent.schema
                        ? `${partitionParent.schema}.${partitionParent.name}`
                        : partitionParent.name}
                    </span>
                  </div>
                  {partitionParent.strategy && (
                    <div>
                      <span className="text-muted">Strategy: </span>
                      <span className="text-primary">{partitionParent.strategy}</span>
                    </div>
                  )}
                  {partitionParent.expression && (
                    <div className="sm:col-span-3">
                      <span className="text-muted">Partition Bound: </span>
                      <code className="rounded bg-surface px-1.5 py-0.5 text-foreground">
                        {partitionParent.expression}
                      </code>
                    </div>
                  )}
                </div>
              </div>
            )}

            {(partitions.length > 0 || structure?.partitionStrategy) && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-surface px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-violet-500" />
                    <span className="font-semibold text-foreground">
                      Child Partitions ({partitions.length})
                    </span>
                    {structure?.partitionStrategy && (
                      <Badge variant="dev">{structure.partitionStrategy}</Badge>
                    )}
                  </div>
                </div>

                {partitions.length === 0 ? (
                  <div className="rounded border border-dashed border-border py-8 text-center text-muted">
                    No child partitions attached to this partitioned table yet.
                  </div>
                ) : (
                  <table className="w-full border-collapse border border-border text-left">
                    <thead className="bg-surface text-[11px] uppercase text-muted">
                      <tr>
                        <th className="border-b border-border px-2.5 py-1.5">Partition Name</th>
                        <th className="border-b border-border px-2.5 py-1.5">Bound / Expression</th>
                        <th className="border-b border-border px-2.5 py-1.5">Est. Rows</th>
                        <th className="border-b border-border px-2.5 py-1.5">Type</th>
                        <th className="border-b border-border px-2.5 py-1.5">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {partitions.map((p) => {
                        const qualified = p.schema ? `${p.schema}.${p.name}` : p.name;
                        return (
                          <tr
                            key={qualified}
                            className="border-b border-border/60 hover:bg-surface-muted/40"
                          >
                            <td className="px-2.5 py-1.5 font-semibold text-foreground">
                              {qualified}
                            </td>
                            <td className="max-w-md px-2.5 py-1.5 text-[11px] text-primary">
                              {p.expression ?? "—"}
                            </td>
                            <td className="px-2.5 py-1.5 tabular-nums text-muted">
                              {p.rowCountEstimate != null
                                ? p.rowCountEstimate.toLocaleString()
                                : "—"}
                            </td>
                            <td className="px-2.5 py-1.5">
                              <Badge variant={p.isTable ? "dev" : "default"}>
                                {p.isTable ? "Child Table" : "Storage Partition"}
                              </Badge>
                            </td>
                            <td className="px-2.5 py-1.5">
                              {p.isTable ? (
                                <div className="flex items-center gap-1">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() =>
                                      openTableTab({
                                        sessionId: tab.sessionId,
                                        connectionId: tab.connectionId,
                                        schema: p.schema ?? tab.schema ?? null,
                                        table: p.name,
                                      })
                                    }
                                  >
                                    <Table2 className="h-3 w-3" /> Data
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() =>
                                      openStructureTab({
                                        sessionId: tab.sessionId,
                                        connectionId: tab.connectionId,
                                        schema: p.schema ?? tab.schema ?? null,
                                        table: p.name,
                                      })
                                    }
                                  >
                                    <Layers className="h-3 w-3" /> Structure
                                  </Button>
                                </div>
                              ) : (
                                <span className="text-[11px] text-muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        )}

        {/* DDL Tab */}
        {subTab === "ddl" && (
          <div className="space-y-2">
            <div className="flex items-center justify-end gap-1.5">
              <Button
                variant="outline"
                size="xs"
                disabled={!ddl}
                onClick={() => {
                  void navigator.clipboard.writeText(ddl);
                  pushToast({ kind: "success", title: "Copied DDL to clipboard" });
                }}
              >
                <Copy className="h-3.5 w-3.5" /> Copy DDL
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={!ddl}
                onClick={() =>
                  openQueryTab({
                    sessionId: tab.sessionId,
                    connectionId: tab.connectionId,
                    title: `DDL: ${tableName}`,
                    sql: ddl,
                  })
                }
              >
                <FileCode2 className="h-3.5 w-3.5" /> Open in Query Tab
              </Button>
            </div>
            <pre className="rounded border border-border bg-surface p-3 text-xs leading-relaxed text-foreground">
              {ddl || "-- DDL not available"}
            </pre>
          </div>
        )}

        <datalist id={colNamesListId}>
          {(structure?.columns ?? []).map((c) => (
            <option key={c.name} value={c.name} />
          ))}
        </datalist>
        <datalist id={refTablesListId}>
          {knownTables.map((t) => (
            <option key={`${t.schema ?? ""}.${t.name}`} value={t.name} />
          ))}
        </datalist>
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
