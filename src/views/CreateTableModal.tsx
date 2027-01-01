import { Code2, KeyRound, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { SqlPreviewModal } from "../components/Modals/SqlPreviewModal";
import { Button, Input, ModalDialog, Select, Switch } from "../components/ui/primitives";
import {
  api,
  type ColumnDef,
  type CreateTableSpec,
  type ForeignKeyDef,
  type IndexDef,
} from "../lib/bindings";
import { errorText } from "../lib/format";
import { DATA_TYPES_BY_ENGINE } from "../lib/sqlHelpers";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import { engineSupportsComments, normalizeComment } from "./structureOps";

interface DraftColumn {
  id: string;
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  comment: string;
}

interface DraftIndex {
  id: string;
  name: string;
  columns: string;
  isUnique: boolean;
}

interface DraftFk {
  id: string;
  name: string;
  columns: string;
  refSchema: string;
  refTable: string;
  refColumns: string;
  onDelete: string;
  onUpdate: string;
}

const FK_ACTIONS = ["", "CASCADE", "SET NULL", "RESTRICT", "NO ACTION"];

let rowSeq = 1;

function defaultIdColumn(engine: string): DraftColumn {
  const dataType =
    engine === "postgres"
      ? "BIGSERIAL"
      : engine === "sqlite"
        ? "INTEGER"
        : engine === "oracle"
          ? "NUMBER(19)"
          : "BIGINT";
  return {
    id: `col-${rowSeq++}`,
    name: "id",
    dataType,
    nullable: false,
    defaultValue: "",
    isPrimaryKey: true,
    isAutoIncrement: engine !== "postgres",
    comment: "",
  };
}

export function CreateTableModal() {
  const target = useUiStore((s) => s.createTableTarget);
  const close = useUiStore((s) => s.closeCreateTableModal);
  const pushToast = useUiStore((s) => s.pushToast);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);

  const session = useConnectionStore((s) =>
    target ? s.activeSessions[target.sessionId] : undefined,
  );
  const schemaMeta = useSchemaStore((s) => (target ? s.bySession[target.sessionId] : undefined));
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);

  const engine = session?.engine ?? "postgres";
  const supportsComments = engineSupportsComments(engine);
  const suggestedTypes = DATA_TYPES_BY_ENGINE[engine] ?? DATA_TYPES_BY_ENGINE.postgres;

  const [section, setSection] = useState<"columns" | "indexes" | "fks">("columns");
  const [schemaName, setSchemaName] = useState<string>("");
  const [tableName, setTableName] = useState("");
  const [tableComment, setTableComment] = useState("");
  const [columns, setColumns] = useState<DraftColumn[]>([]);
  const [indexes, setIndexes] = useState<DraftIndex[]>([]);
  const [foreignKeys, setForeignKeys] = useState<DraftFk[]>([]);
  const [previewSql, setPreviewSql] = useState<string[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target) {
      setSchemaName(target.schema ?? "");
      setTableName("");
      setTableComment("");
      setColumns([
        defaultIdColumn(engine),
        {
          id: `col-${rowSeq++}`,
          name: "name",
          dataType: engine === "sqlite" ? "TEXT" : engine === "oracle" ? "VARCHAR2(255)" : "VARCHAR(255)",
          nullable: false,
          defaultValue: "",
          isPrimaryKey: false,
          isAutoIncrement: false,
          comment: "",
        },
      ]);
      setIndexes([]);
      setForeignKeys([]);
      setPreviewSql(null);
      setError(null);
      setSection("columns");
    }
  }, [target, engine]);

  const knownTables = useMemo(() => schemaMeta?.cache?.tables ?? [], [schemaMeta]);

  if (!target) return null;

  const buildSpec = (): CreateTableSpec | null => {
    const trimmedName = tableName.trim();
    if (!trimmedName) {
      setError("Table name is required.");
      return null;
    }
    const validCols = columns.filter((c) => c.name.trim().length > 0);
    if (validCols.length === 0) {
      setError("At least one column is required.");
      return null;
    }
    const colDefs: ColumnDef[] = validCols.map((c, idx) => ({
      name: c.name.trim(),
      dataType: c.dataType.trim() || "TEXT",
      nullable: c.isPrimaryKey ? false : c.nullable,
      defaultValue: c.defaultValue.trim() || null,
      isPrimaryKey: c.isPrimaryKey,
      isAutoIncrement: c.isAutoIncrement,
      comment: supportsComments ? normalizeComment(c.comment) : null,
      ordinalPosition: idx + 1,
    }));

    const idxDefs: IndexDef[] = indexes
      .filter((i) => i.name.trim() && i.columns.trim())
      .map((i) => ({
        name: i.name.trim(),
        columns: i.columns
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        isUnique: i.isUnique,
        isPrimary: false,
        indexType: null,
      }));

    const fkDefs: ForeignKeyDef[] = foreignKeys
      .filter((f) => f.name.trim() && f.columns.trim() && f.refTable.trim() && f.refColumns.trim())
      .map((f) => ({
        name: f.name.trim(),
        columns: f.columns
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        refSchema: f.refSchema.trim() || null,
        refTable: f.refTable.trim(),
        refColumns: f.refColumns
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        onDelete: f.onDelete || null,
        onUpdate: f.onUpdate || null,
      }));

    return {
      schema: schemaName.trim() || null,
      name: trimmedName,
      columns: colDefs,
      indexes: idxDefs,
      foreignKeys: fkDefs,
      comment: supportsComments ? normalizeComment(tableComment) : null,
    };
  };

  const handlePreview = async () => {
    setError(null);
    const spec = buildSpec();
    if (!spec) return;
    try {
      const stmts = await api.previewCreateTable(target.sessionId, spec);
      setPreviewSql(stmts);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleCreate = async () => {
    if (!previewSql) return;
    setCreating(true);
    setError(null);
    try {
      await api.applyDdlStatements(target.sessionId, previewSql);
      await loadSessionMetadata(target.sessionId, true);
      const qualified = schemaName.trim() ? `${schemaName.trim()}.${tableName.trim()}` : tableName.trim();
      setStatusMessage(`Created table ${qualified}`);
      pushToast({ kind: "success", title: `Created table ${qualified}` });
      setPreviewSql(null);
      close();
    } catch (err) {
      setError(errorText(err));
      setPreviewSql(null);
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <ModalDialog
        open={true}
        onOpenChange={(open) => {
          if (!open && !creating) close();
        }}
        title="Create Table"
        description={`Design a new table for ${session?.connectionName ?? "active session"} (${engine.toUpperCase()}).`}
        className="max-w-4xl"
      >
        <datalist id="create-table-types">
          {suggestedTypes.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>

        <div className="space-y-3 text-xs">
          {/* Header fields */}
          <div className="grid grid-cols-3 gap-2.5">
            <label className="space-y-1">
              <span className="font-medium text-muted">Schema</span>
              <Input
                value={schemaName}
                onChange={(e) => setSchemaName(e.target.value)}
                placeholder={engine === "sqlite" ? "(default)" : "public"}
                list="create-table-schemas"
              />
              <datalist id="create-table-schemas">
                {(schemaMeta?.schemas ?? []).map((s) => (
                  <option key={s.name} value={s.name} />
                ))}
              </datalist>
            </label>
            <label className="space-y-1">
              <span className="font-medium text-muted">Table Name *</span>
              <Input
                autoFocus
                value={tableName}
                onChange={(e) => setTableName(e.target.value)}
                placeholder="users"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-muted">Table Comment</span>
              <Input
                value={tableComment}
                onChange={(e) => setTableComment(e.target.value)}
                placeholder={supportsComments ? "Optional description" : "Not supported"}
                disabled={!supportsComments}
              />
            </label>
          </div>

          {/* Sub-tabs */}
          <div className="flex items-center gap-1.5 border-b border-border pb-2">
            {(
              [
                ["columns", `Columns (${columns.length})`],
                ["indexes", `Indexes (${indexes.length})`],
                ["fks", `Foreign Keys (${foreignKeys.length})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setSection(k)}
                className={`rounded px-2.5 py-1 font-medium ${
                  section === k
                    ? "bg-primary text-primary-foreground"
                    : "text-muted hover:bg-surface-muted"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Columns */}
          {section === "columns" && (
            <div className="space-y-2">
              <div className="max-h-72 overflow-auto rounded border border-border">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead className="sticky top-0 bg-surface text-muted">
                    <tr>
                      <th className="border-b border-border px-2 py-1.5">Name *</th>
                      <th className="border-b border-border px-2 py-1.5">Data Type</th>
                      <th className="border-b border-border px-2 py-1.5 text-center">PK</th>
                      <th className="border-b border-border px-2 py-1.5 text-center">AI</th>
                      <th className="border-b border-border px-2 py-1.5 text-center">Null</th>
                      <th className="border-b border-border px-2 py-1.5">Default</th>
                      {supportsComments && (
                        <th className="border-b border-border px-2 py-1.5">Comment</th>
                      )}
                      <th className="border-b border-border px-2 py-1.5" />
                    </tr>
                  </thead>
                  <tbody>
                    {columns.map((col, idx) => (
                      <tr key={col.id} className="border-b border-border/60">
                        <td className="px-1.5 py-1">
                          <Input
                            value={col.name}
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) => (i === idx ? { ...c, name: e.target.value } : c)),
                              )
                            }
                            placeholder="column_name"
                            className="h-6 text-[11px]"
                          />
                        </td>
                        <td className="px-1.5 py-1">
                          <Input
                            value={col.dataType}
                            list="create-table-types"
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) =>
                                  i === idx ? { ...c, dataType: e.target.value } : c,
                                ),
                              )
                            }
                            placeholder="VARCHAR(255)"
                            className="h-6 w-36 text-[11px]"
                          />
                        </td>
                        <td className="px-1.5 py-1 text-center">
                          <input
                            type="checkbox"
                            checked={col.isPrimaryKey}
                            aria-label={`Primary Key for ${col.name || idx}`}
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) =>
                                  i === idx
                                    ? {
                                        ...c,
                                        isPrimaryKey: e.target.checked,
                                        nullable: e.target.checked ? false : c.nullable,
                                      }
                                    : c,
                                ),
                              )
                            }
                          />
                        </td>
                        <td className="px-1.5 py-1 text-center">
                          <input
                            type="checkbox"
                            checked={col.isAutoIncrement}
                            aria-label={`Auto Increment for ${col.name || idx}`}
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) =>
                                  i === idx ? { ...c, isAutoIncrement: e.target.checked } : c,
                                ),
                              )
                            }
                          />
                        </td>
                        <td className="px-1.5 py-1 text-center">
                          <input
                            type="checkbox"
                            checked={col.nullable}
                            disabled={col.isPrimaryKey}
                            aria-label={`Nullable for ${col.name || idx}`}
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) =>
                                  i === idx ? { ...c, nullable: e.target.checked } : c,
                                ),
                              )
                            }
                          />
                        </td>
                        <td className="px-1.5 py-1">
                          <Input
                            value={col.defaultValue}
                            onChange={(e) =>
                              setColumns((prev) =>
                                prev.map((c, i) =>
                                  i === idx ? { ...c, defaultValue: e.target.value } : c,
                                ),
                              )
                            }
                            placeholder="NULL / NOW()"
                            className="h-6 w-28 text-[11px]"
                          />
                        </td>
                        {supportsComments && (
                          <td className="px-1.5 py-1">
                            <Input
                              value={col.comment}
                              onChange={(e) =>
                                setColumns((prev) =>
                                  prev.map((c, i) =>
                                    i === idx ? { ...c, comment: e.target.value } : c,
                                  ),
                                )
                              }
                              placeholder="Optional"
                              className="h-6 w-32 text-[11px]"
                            />
                          </td>
                        )}
                        <td className="px-1.5 py-1 text-right">
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={columns.length <= 1}
                            onClick={() =>
                              setColumns((prev) => prev.filter((_, i) => i !== idx))
                            }
                            title="Remove column"
                          >
                            <Trash2 className="h-3 w-3 text-danger" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex items-center justify-between">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    setColumns((prev) => [
                      ...prev,
                      {
                        id: `col-${rowSeq++}`,
                        name: "",
                        dataType:
                          engine === "sqlite"
                            ? "TEXT"
                            : engine === "oracle"
                              ? "VARCHAR2(255)"
                              : "VARCHAR(255)",
                        nullable: true,
                        defaultValue: "",
                        isPrimaryKey: false,
                        isAutoIncrement: false,
                        comment: "",
                      },
                    ])
                  }
                >
                  <Plus className="h-3.5 w-3.5" /> Add Column
                </Button>
                <span className="flex items-center gap-1 text-[11px] text-muted">
                  <KeyRound className="h-3 w-3 text-amber-500" />
                  PK:{" "}
                  {columns
                    .filter((c) => c.isPrimaryKey && c.name.trim())
                    .map((c) => c.name.trim())
                    .join(", ") || "(none)"}
                </span>
              </div>
            </div>
          )}

          {/* Indexes */}
          {section === "indexes" && (
            <div className="space-y-2">
              <div className="max-h-64 space-y-1.5 overflow-auto">
                {indexes.length === 0 && (
                  <div className="rounded border border-dashed border-border py-6 text-center text-muted">
                    No secondary indexes defined yet.
                  </div>
                )}
                {indexes.map((idxItem, i) => (
                  <div
                    key={idxItem.id}
                    className="flex flex-wrap items-center gap-2 rounded border border-border bg-surface p-2"
                  >
                    <Input
                      value={idxItem.name}
                      onChange={(e) =>
                        setIndexes((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)),
                        )
                      }
                      placeholder={`idx_${tableName || "table"}_col`}
                      className="h-6 w-44 text-[11px]"
                    />
                    <Input
                      value={idxItem.columns}
                      onChange={(e) =>
                        setIndexes((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, columns: e.target.value } : x)),
                        )
                      }
                      placeholder="col1, col2"
                      className="h-6 flex-1 text-[11px]"
                    />
                    <div className="flex items-center gap-1.5">
                      <Switch
                        checked={idxItem.isUnique}
                        onCheckedChange={(checked) =>
                          setIndexes((prev) =>
                            prev.map((x, k) => (k === i ? { ...x, isUnique: checked } : x)),
                          )
                        }
                      />
                      <span className="text-[11px] text-muted">Unique</span>
                    </div>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setIndexes((prev) => prev.filter((_, k) => k !== i))}
                    >
                      <Trash2 className="h-3 w-3 text-danger" />
                    </Button>
                  </div>
                ))}
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() =>
                  setIndexes((prev) => [
                    ...prev,
                    {
                      id: `idx-${rowSeq++}`,
                      name: `idx_${tableName || "tbl"}_${prev.length + 1}`,
                      columns: columns[0]?.name ?? "",
                      isUnique: false,
                    },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" /> Add Index
              </Button>
            </div>
          )}

          {/* Foreign Keys */}
          {section === "fks" && (
            <div className="space-y-2">
              <div className="max-h-64 space-y-2 overflow-auto">
                {foreignKeys.length === 0 && (
                  <div className="rounded border border-dashed border-border py-6 text-center text-muted">
                    No foreign keys defined yet.
                  </div>
                )}
                {foreignKeys.map((fk, i) => (
                  <div
                    key={fk.id}
                    className="grid grid-cols-12 items-center gap-1.5 rounded border border-border bg-surface p-2"
                  >
                    <Input
                      value={fk.name}
                      onChange={(e) =>
                        setForeignKeys((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)),
                        )
                      }
                      placeholder="fk_name"
                      className="col-span-2 h-6 text-[11px]"
                    />
                    <Input
                      value={fk.columns}
                      onChange={(e) =>
                        setForeignKeys((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, columns: e.target.value } : x)),
                        )
                      }
                      placeholder="local_col"
                      className="col-span-2 h-6 text-[11px]"
                    />
                    <Input
                      value={fk.refTable}
                      list="create-table-ref-tables"
                      onChange={(e) =>
                        setForeignKeys((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, refTable: e.target.value } : x)),
                        )
                      }
                      placeholder="ref_table"
                      className="col-span-3 h-6 text-[11px]"
                    />
                    <Input
                      value={fk.refColumns}
                      onChange={(e) =>
                        setForeignKeys((prev) =>
                          prev.map((x, k) => (k === i ? { ...x, refColumns: e.target.value } : x)),
                        )
                      }
                      placeholder="id"
                      className="col-span-2 h-6 text-[11px]"
                    />
                    <div className="col-span-2">
                      <Select
                        size="xs"
                        aria-label="On Delete action"
                        value={fk.onDelete || "__none__"}
                        onValueChange={(val) =>
                          setForeignKeys((prev) =>
                            prev.map((x, k) =>
                              k === i ? { ...x, onDelete: val === "__none__" ? "" : val } : x,
                            ),
                          )
                        }
                        options={FK_ACTIONS.map((a) => ({
                          value: a || "__none__",
                          label: a ? `DEL: ${a}` : "ON DELETE: default",
                        }))}
                      />
                    </div>
                    <div className="col-span-1 text-right">
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setForeignKeys((prev) => prev.filter((_, k) => k !== i))}
                      >
                        <Trash2 className="h-3 w-3 text-danger" />
                      </Button>
                    </div>
                  </div>
                ))}
                <datalist id="create-table-ref-tables">
                  {knownTables.map((t) => (
                    <option key={`${t.schema ?? ""}.${t.name}`} value={t.name} />
                  ))}
                </datalist>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() =>
                  setForeignKeys((prev) => [
                    ...prev,
                    {
                      id: `fk-${rowSeq++}`,
                      name: `fk_${tableName || "tbl"}_${prev.length + 1}`,
                      columns: "",
                      refSchema: schemaName,
                      refTable: "",
                      refColumns: "id",
                      onDelete: "",
                      onUpdate: "",
                    },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" /> Add Foreign Key
              </Button>
            </div>
          )}

          {error && (
            <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button variant="ghost" onClick={close} disabled={creating}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void handlePreview()} disabled={creating}>
              <Code2 className="h-3.5 w-3.5" /> Preview CREATE TABLE
            </Button>
          </div>
        </div>
      </ModalDialog>

      <SqlPreviewModal
        open={Boolean(previewSql)}
        onOpenChange={(open) => {
          if (!open) setPreviewSql(null);
        }}
        title={`CREATE TABLE Preview — ${tableName || "new_table"}`}
        sql={previewSql ? previewSql.map((s) => `${s};`).join("\n\n") : ""}
        confirmLabel="Create Table"
        loading={creating}
        onConfirm={handleCreate}
      />
    </>
  );
}
