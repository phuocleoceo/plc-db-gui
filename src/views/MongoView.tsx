import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleAlert,
  Copy,
  Download,
  Eye,
  KeyRound,
  Layers,
  ListTree,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { JsonEditorDialog } from "../components/Json/JsonEditorDialog";
import { JsonTreeView } from "../components/Json/JsonTreeView";
import { Badge, Button, Input, Select, Switch, Textarea } from "../components/ui/primitives";
import { api } from "../lib/bindings";
import { cn } from "../lib/cn";
import { errorText } from "../lib/format";
import {
  formatJson,
  isPlainObject,
  previewJson,
  type JsonObject,
  type JsonValue,
} from "../lib/json";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore } from "../stores/useUiStore";
import {
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores/useWorkspaceStore";

const PAGE_SIZES = [20, 50, 100, 200, 500];
const MAX_TABLE_COLUMNS = 40;
const NEW_DOCUMENT = '{\n  "name": "example"\n}';

interface DocsPage {
  docs: JsonObject[];
  totalCount: number | null;
  elapsedMs: number;
}

type EditorState =
  | { kind: "edit"; doc: JsonObject }
  | { kind: "view"; doc: JsonObject }
  | { kind: "insert" };

const fmtCount = (n: number) => n.toLocaleString();

/** Documents of one collection; the Object Tree lists databases and collections. */
export function MongoView({
  tab,
  isDark,
}: {
  tab: WorkspaceTab;
  isDark: boolean;
}) {
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const readOnly = session?.readOnly ?? false;

  const adjustRowEstimate = useSchemaStore((s) => s.adjustRowEstimate);
  const pinTab = useWorkspaceStore((s) => s.pinTab);
  const database = tab.database ?? "";
  const collection = tab.table ?? "";

  const keepTab = () => {
    if (tab.isPreview) pinTab(tab.id);
  };

  // Sub-tabs: Documents / Indexes / Aggregation / Stats
  const [mongoTab, setMongoTab] = useState<"docs" | "indexes" | "aggregate" | "stats">("docs");

  // ─── Documents ─────────────────────────────────────────────────────────────
  const [filterJson, setFilterJson] = useState("{}");
  const [sortJson, setSortJson] = useState("");
  const [projectionJson, setProjectionJson] = useState("");
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(0);
  const [viewMode, setViewMode] = useState<"tree" | "table">("tree");
  const [result, setResult] = useState<DocsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);

  // Indexes state
  const [indexes, setIndexes] = useState<JsonObject[]>([]);
  const [indexesLoading, setIndexesLoading] = useState(false);
  const [newIndexKeys, setNewIndexKeys] = useState('{"field": 1}');
  const [newIndexName, setNewIndexName] = useState("");
  const [newIndexUnique, setNewIndexUnique] = useState(false);

  // Aggregation state (P3-09: Stage Builder + Raw JSON + Explain + Export)
  interface AggStageItem {
    id: string;
    operator: string;
    bodyJson: string;
    enabled: boolean;
  }
  const AGG_TEMPLATES: Record<string, string> = {
    $match: '{\n  "status": "active"\n}',
    $project: '{\n  "_id": 1,\n  "name": 1\n}',
    $group: '{\n  "_id": "$category",\n  "count": { "$sum": 1 }\n}',
    $sort: '{\n  "_id": -1\n}',
    $limit: "20",
    $skip: "0",
    $unwind: '"$tags"',
    $lookup: '{\n  "from": "other_collection",\n  "localField": "refId",\n  "foreignField": "_id",\n  "as": "joined"\n}',
  };
  const [aggMode, setAggMode] = useState<"builder" | "raw">("builder");
  const [aggStages, setAggStages] = useState<AggStageItem[]>([
    { id: "s1", operator: "$match", bodyJson: "{}", enabled: true },
    { id: "s2", operator: "$limit", bodyJson: "20", enabled: true },
  ]);
  const [pipelineJson, setPipelineJson] = useState(
    '[\n  { "$match": {} },\n  { "$limit": 20 }\n]',
  );
  const [aggDocs, setAggDocs] = useState<JsonValue[] | null>(null);
  const [aggExplain, setAggExplain] = useState<JsonValue | null>(null);
  const [aggLoading, setAggLoading] = useState(false);
  const [aggError, setAggError] = useState<string | null>(null);

  // Collection stats state
  const [collStats, setCollStats] = useState<JsonObject | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);

  // Inputs are read through refs: typing must not run a find + count per keystroke.
  const queryRef = useRef({ filterJson, sortJson, projectionJson });
  queryRef.current = { filterJson, sortJson, projectionJson };
  const loadSeq = useRef(0);
  const [queryVersion, setQueryVersion] = useState(0);
  /** Query (collection + filter) whose total is already known: paging it skips the count. */
  const countedRef = useRef<{ key: string; total: number | null } | null>(null);

  const loadDocuments = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setQueryError(null);
    const filter = queryRef.current.filterJson.trim() || "{}";
    const countKey = JSON.stringify([database, collection, filter]);
    const counted =
      countedRef.current?.key === countKey ? countedRef.current : null;
    try {
      const res = await api.mongoFindDocuments(tab.sessionId, {
        database,
        collection,
        filterJson: filter,
        sortJson: queryRef.current.sortJson.trim() || null,
        projectionJson: queryRef.current.projectionJson.trim() || null,
        limit: pageSize,
        skip: page * pageSize,
        withCount: !counted,
        preview: true,
      });
      if (seq !== loadSeq.current) return; // superseded by a newer request
      const docs = res.documents.map((raw) => {
        try {
          const v = JSON.parse(raw) as JsonValue;
          return isPlainObject(v) ? v : { value: v };
        } catch {
          return { _raw: raw } as JsonObject;
        }
      });
      const totalCount = counted ? counted.total : (res.totalCount ?? null);
      if (!counted) countedRef.current = { key: countKey, total: totalCount };
      setResult({ docs, totalCount, elapsedMs: res.elapsedMs });
      setStatusMessage(
        `${database}.${collection}: ${docs.length} docs (${res.elapsedMs}ms)`,
      );
    } catch (err) {
      if (seq === loadSeq.current) {
        setResult(null);
        setQueryError(errorText(err));
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [tab.sessionId, database, collection, page, pageSize, setStatusMessage]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments, queryVersion]);

  const runQuery = () => {
    countedRef.current = null; // explicit Find: refresh the total too
    setPage(0);
    setQueryVersion((v) => v + 1);
  };

  const loadIndexes = useCallback(async () => {
    setIndexesLoading(true);
    try {
      const raw = await api.mongoRunCommand(
        tab.sessionId,
        database,
        JSON.stringify({ listIndexes: collection }),
      );
      const parsed = JSON.parse(raw) as { cursor?: { firstBatch?: JsonObject[] } };
      setIndexes(parsed.cursor?.firstBatch ?? []);
    } catch (err) {
      pushToast({ kind: "error", title: "Failed to load indexes", detail: errorText(err) });
    } finally {
      setIndexesLoading(false);
    }
  }, [tab.sessionId, database, collection, pushToast]);

  const loadStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const raw = await api.mongoRunCommand(
        tab.sessionId,
        database,
        JSON.stringify({ collStats: collection }),
      );
      const parsed = JSON.parse(raw) as JsonObject;
      setCollStats(parsed);
    } catch (err) {
      pushToast({ kind: "error", title: "Failed to load collection stats", detail: errorText(err) });
    } finally {
      setStatsLoading(false);
    }
  }, [tab.sessionId, database, collection, pushToast]);

  useEffect(() => {
    if (mongoTab === "indexes") void loadIndexes();
    else if (mongoTab === "stats") void loadStats();
  }, [mongoTab, loadIndexes, loadStats]);

  const handleCreateIndex = async () => {
    try {
      const keyObj = JSON.parse(newIndexKeys) as Record<string, unknown>;
      const indexDef: Record<string, unknown> = { key: keyObj };
      if (newIndexName.trim()) indexDef.name = newIndexName.trim();
      else indexDef.name = Object.keys(keyObj).join("_") + "_idx";
      if (newIndexUnique) indexDef.unique = true;
      await api.mongoRunCommand(
        tab.sessionId,
        database,
        JSON.stringify({ createIndexes: collection, indexes: [indexDef] }),
      );
      pushToast({ kind: "success", title: `Created index "${String(indexDef.name)}"` });
      setNewIndexName("");
      await loadIndexes();
    } catch (err) {
      pushToast({ kind: "error", title: "Create index failed", detail: errorText(err) });
    }
  };

  const handleDropIndex = async (indexName: string, confirmedProd = false) => {
    if (session?.environment === "prod" && !confirmedProd) {
      requestDangerConfirm({
        title: `Drop MongoDB index "${indexName}" on Production?`,
        description: `This drops index "${indexName}" from ${database}.${collection}.`,
        connectionId: tab.connectionId,
        connectionName: session?.connectionName,
        connectionColor: session?.color ?? null,
        databaseName: database,
        environment: session?.environment,
        readOnly,
        confirmLabel: "Drop Index",
        warnings: [
          {
            kind: "DROP",
            line: 0,
            reason: "Dropping an index on Production can impact query latency.",
            statementPreview: `db.${collection}.dropIndex(${JSON.stringify(indexName)})`,
            targetObject: indexName,
          },
        ],
        onConfirm: () => {
          void handleDropIndex(indexName, true);
        },
      });
      return;
    }
    try {
      await api.mongoRunCommand(
        tab.sessionId,
        database,
        JSON.stringify({ dropIndexes: collection, index: indexName }),
        confirmedProd,
      );
      pushToast({ kind: "success", title: `Dropped index "${indexName}"` });
      await loadIndexes();
    } catch (err) {
      pushToast({ kind: "error", title: "Drop index failed", detail: errorText(err) });
    }
  };

  const buildPipelineFromStages = (stages: AggStageItem[]): unknown[] => {
    const out: unknown[] = [];
    for (const s of stages) {
      if (!s.enabled) continue;
      const body = JSON.parse(s.bodyJson.trim() || "{}");
      out.push({ [s.operator]: body });
    }
    return out;
  };

  const syncStagesToJson = (nextStages: AggStageItem[]) => {
    setAggStages(nextStages);
    try {
      setPipelineJson(JSON.stringify(buildPipelineFromStages(nextStages), null, 2));
    } catch {
      // Keep previous JSON while user is typing invalid stage JSON
    }
  };

  const handleRunAggregation = async (explain = false) => {
    setAggLoading(true);
    setAggError(null);
    setAggExplain(null);
    try {
      const pipeline =
        aggMode === "builder"
          ? buildPipelineFromStages(aggStages)
          : (JSON.parse(pipelineJson) as unknown[]);
      if (!Array.isArray(pipeline)) throw new Error("Pipeline must be a JSON array of stages.");
      if (explain) {
        const raw = await api.mongoRunCommand(
          tab.sessionId,
          database,
          JSON.stringify({
            explain: { aggregate: collection, pipeline, cursor: {} },
            verbosity: "executionStats",
          }),
        );
        setAggExplain(JSON.parse(raw) as JsonValue);
        setAggDocs(null);
      } else {
        const raw = await api.mongoRunCommand(
          tab.sessionId,
          database,
          JSON.stringify({ aggregate: collection, pipeline, cursor: {} }),
        );
        const parsed = JSON.parse(raw) as { cursor?: { firstBatch?: JsonValue[] } };
        setAggDocs(parsed.cursor?.firstBatch ?? []);
      }
    } catch (err) {
      setAggError(errorText(err));
    } finally {
      setAggLoading(false);
    }
  };

  const handleExportAggResults = async () => {
    if (!aggDocs) return;
    const chosen = await api.pickSaveFile(`${collection}_aggregate.json`, "JSON", ["json"]);
    if (!chosen) return;
    try {
      await api.writeExportFile(chosen, JSON.stringify(aggDocs, null, 2), false);
      pushToast({
        kind: "success",
        title: `Exported ${aggDocs.length} aggregation doc(s)`,
        detail: chosen,
      });
    } catch (err) {
      pushToast({ kind: "error", title: "Export failed", detail: errorText(err) });
    }
  };

  const totalCount = result?.totalCount ?? null;
  const pageCount =
    totalCount != null ? Math.max(1, Math.ceil(totalCount / pageSize)) : null;
  const firstRow = result && result.docs.length ? page * pageSize + 1 : 0;
  const lastRow = result ? page * pageSize + result.docs.length : 0;
  const hasNext =
    pageCount != null
      ? page + 1 < pageCount
      : (result?.docs.length ?? 0) === pageSize;

  // ─── Mutations ─────────────────────────────────────────────────────────────
  const hasDocumentId = (doc: JsonObject) => "_id" in doc && doc._id !== undefined;
  const idFilter = (doc: JsonObject) => {
    if (!hasDocumentId(doc)) {
      throw new Error(
        "Document has no _id (remove _id: 0 from projection to edit or delete this document).",
      );
    }
    return JSON.stringify({ _id: doc._id });
  };

  const handleSaveDocument = async (original: JsonObject, value: JsonValue) => {
    if (!isPlainObject(value))
      throw new Error("A MongoDB document must be a JSON object");
    if (
      "_id" in value &&
      JSON.stringify(value._id) !== JSON.stringify(original._id)
    ) {
      throw new Error("_id cannot be changed. Insert a new document instead.");
    }
    const modified = await api.mongoReplaceDocument(
      tab.sessionId,
      database,
      collection,
      idFilter(original),
      JSON.stringify(value),
    );
    setEditor(null);
    keepTab();
    pushToast({
      kind: "success",
      title: modified ? "Document updated" : "No changes saved",
      detail: `_id: ${previewJson(original._id ?? null)}`,
    });
    await loadDocuments();
  };

  const handleInsertDocument = async (value: JsonValue) => {
    if (!isPlainObject(value))
      throw new Error("A MongoDB document must be a JSON object");
    const insertedId = await api.mongoInsertDocument(
      tab.sessionId,
      database,
      collection,
      JSON.stringify(value),
    );
    setEditor(null);
    keepTab();
    countedRef.current = null;
    let idText = insertedId;
    try {
      idText = previewJson(JSON.parse(insertedId) as JsonValue);
    } catch {
      /* keep raw */
    }
    pushToast({
      kind: "success",
      title: "Document inserted",
      detail: `_id: ${idText}`,
    });
    await loadDocuments();
    adjustRowEstimate(tab.sessionId, database, collection, 1);
  };

  const handleDeleteDocument = (doc: JsonObject) => {
    if (!hasDocumentId(doc)) {
      pushToast({
        kind: "warning",
        title: "Cannot delete document without _id",
        detail: "Remove _id: 0 from your projection before editing or deleting documents.",
      });
      return;
    }
    const idText = previewJson(doc._id ?? null);
    requestDangerConfirm({
      title: "Delete document?",
      description: `This permanently deletes the document from ${database}.${collection}.`,
      connectionId: tab.connectionId,
      connectionName: session?.connectionName,
      connectionColor: session?.color ?? null,
      databaseName: database,
      environment: session?.environment,
      readOnly,
      confirmLabel: "Delete",
      warnings: [
        {
          kind: "DELETE",
          line: 0,
          reason: "deleteOne will remove this document; it cannot be undone.",
          statementPreview: `db.${collection}.deleteOne({ _id: ${idText} })`,
          targetObject: collection,
        },
      ],
      onConfirm: () => {
        void (async () => {
          try {
            const deleted = await api.mongoDeleteDocument(
              tab.sessionId,
              database,
              collection,
              idFilter(doc),
              true,
            );
            countedRef.current = null;
            pushToast({
              kind: "success",
              title: "Document deleted",
              detail: `_id: ${idText}`,
            });
            await loadDocuments();
            adjustRowEstimate(tab.sessionId, database, collection, -deleted);
          } catch (err) {
            pushToast({
              kind: "error",
              title: "Delete failed",
              detail: errorText(err),
            });
          }
        })();
      },
    });
  };

  /**
   * The list holds previews (long values shortened), so editing / copying first
   * re-reads the whole document by `_id`.
   */
  const fetchFullDocument = async (
    doc: JsonObject,
  ): Promise<JsonObject | null> => {
    if (!("_id" in doc)) return doc;
    try {
      const res = await api.mongoFindDocuments(tab.sessionId, {
        database,
        collection,
        filterJson: idFilter(doc),
        sortJson: null,
        limit: 1,
        skip: 0,
        withCount: false,
        preview: false,
      });
      if (!res.documents.length) {
        pushToast({
          kind: "warning",
          title: "Document no longer exists",
          detail: previewJson(doc._id),
        });
        return null;
      }
      const full = JSON.parse(res.documents[0]) as JsonValue;
      return isPlainObject(full) ? full : null;
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Failed to load document",
        detail: errorText(err),
      });
      return null;
    }
  };

  const copyDocument = async (doc: JsonObject) => {
    const full = await fetchFullDocument(doc);
    if (!full) return;
    try {
      await navigator.clipboard.writeText(formatJson(full));
      setStatusMessage("Document copied to clipboard");
    } catch {
      setStatusMessage("Could not copy to the clipboard");
    }
  };

  const openDoc = async (doc: JsonObject) => {
    const full = await fetchFullDocument(doc);
    if (!full) return;
    setEditor(
      readOnly ? { kind: "view", doc: full } : { kind: "edit", doc: full },
    );
  };

  // ─── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="h-full bg-background text-xs">
      <div className="flex h-full flex-col">
        {/* Query bar */}
        <div className="space-y-1.5 border-b border-border bg-surface px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-semibold text-foreground">
              <span className="text-muted">{database}.</span>
              {collection}
            </span>

            <div className="flex rounded-md border border-border p-0.5 text-[11px]">
              {(
                [
                  ["docs", "Documents", ListTree],
                  ["indexes", "Indexes", KeyRound],
                  ["aggregate", "Aggregation", Layers],
                  ["stats", "Stats", Activity],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMongoTab(id)}
                  className={cn(
                    "flex items-center gap-1 rounded px-2 py-0.5 font-medium",
                    mongoTab === id
                      ? "bg-primary text-primary-foreground"
                      : "text-muted hover:bg-surface-muted",
                  )}
                >
                  <Icon className="h-3 w-3" /> {label}
                </button>
              ))}
            </div>

            <div className="flex-1" />

            {mongoTab === "docs" && (
              <>
                <div className="flex rounded-md border border-border p-0.5 text-[11px]">
                  {(
                    [
                      ["tree", "JSON", ListTree],
                      ["table", "Table", Table2],
                    ] as const
                  ).map(([m, label, Icon]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setViewMode(m)}
                      className={cn(
                        "flex items-center gap-1 rounded px-2 py-0.5 font-medium",
                        viewMode === m
                          ? "bg-primary text-primary-foreground"
                          : "text-muted hover:bg-surface-muted",
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" /> {label}
                    </button>
                  ))}
                </div>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    openImportExportModal({
                      mode: "export",
                      sessionId: tab.sessionId,
                      schema: database,
                      table: collection,
                    })
                  }
                >
                  <Download className="h-3.5 w-3.5" /> Export
                </Button>
                {!readOnly && (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => setEditor({ kind: "insert" })}
                  >
                    <Plus className="h-3.5 w-3.5" /> Insert
                  </Button>
                )}
              </>
            )}
          </div>
          {mongoTab === "docs" && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-9 shrink-0 font-medium text-muted">Filter</span>
              <Input
                value={filterJson}
                onChange={(e) => {
                  setFilterJson(e.target.value);
                  keepTab();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runQuery();
                }}
                className="min-w-44 flex-1"
                placeholder='{"status": "active", "age": {"$gt": 18}}'
                spellCheck={false}
              />
              <span className="shrink-0 font-medium text-muted">Project</span>
              <Input
                value={projectionJson}
                onChange={(e) => {
                  setProjectionJson(e.target.value);
                  keepTab();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runQuery();
                }}
                className="w-40"
                placeholder='{"name": 1}'
                spellCheck={false}
              />
              <span className="shrink-0 font-medium text-muted">Sort</span>
              <Input
                value={sortJson}
                onChange={(e) => {
                  setSortJson(e.target.value);
                  keepTab();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runQuery();
                }}
                className="w-36"
                placeholder='{"_id": -1}'
                spellCheck={false}
              />
              <Button
                variant="primary"
                size="xs"
                onClick={runQuery}
                disabled={loading}
              >
                {loading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                Find
              </Button>
              {(filterJson.trim() !== "{}" ||
                sortJson.trim() !== "" ||
                projectionJson.trim() !== "") && (
                <Button
                  variant="ghost"
                  size="xs"
                  title="Reset filter, projection & sort"
                  onClick={() => {
                    setFilterJson("{}");
                    setSortJson("");
                    setProjectionJson("");
                    queryRef.current = { filterJson: "{}", sortJson: "", projectionJson: "" };
                    runQuery();
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          )}
        </div>

        {/* Body per sub-tab */}
        {mongoTab === "indexes" ? (
          <div className="min-h-0 flex-1 space-y-4 overflow-auto p-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">
                Indexes ({indexes.length})
              </span>
              <Button
                variant="outline"
                size="xs"
                disabled={indexesLoading}
                onClick={() => void loadIndexes()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${indexesLoading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>
            <table className="w-full border-collapse border border-border text-left">
              <thead className="bg-surface text-[11px] uppercase text-muted">
                <tr>
                  <th className="border-b border-border px-2.5 py-1.5">Name</th>
                  <th className="border-b border-border px-2.5 py-1.5">Keys</th>
                  <th className="border-b border-border px-2.5 py-1.5">Unique</th>
                  {!readOnly && <th className="border-b border-border px-2.5 py-1.5">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {indexes.map((idxObj, i) => {
                  const name = String(idxObj.name ?? i);
                  return (
                    <tr key={name} className="border-b border-border/60">
                      <td className="px-2.5 py-1.5 font-semibold">{name}</td>
                      <td className="px-2.5 py-1.5 text-primary">
                        {JSON.stringify(idxObj.key ?? {})}
                      </td>
                      <td className="px-2.5 py-1.5">
                        {idxObj.unique ? <Badge variant="staging">UNIQUE</Badge> : "NO"}
                      </td>
                      {!readOnly && (
                        <td className="px-2.5 py-1.5">
                          {name !== "_id_" && (
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => void handleDropIndex(name)}
                            >
                              <Trash2 className="h-3 w-3 text-danger" />
                            </Button>
                          )}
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
                  <span className="text-[11px] font-medium text-muted">Index Keys (JSON)</span>
                  <Input
                    value={newIndexKeys}
                    onChange={(e) => setNewIndexKeys(e.target.value)}
                    placeholder='{"email": 1}'
                    className="w-56"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-muted">Name (optional)</span>
                  <Input
                    value={newIndexName}
                    onChange={(e) => setNewIndexName(e.target.value)}
                    placeholder="email_1"
                    className="w-40"
                  />
                </label>
                <div className="flex items-center gap-1.5 pb-1">
                  <Switch checked={newIndexUnique} onCheckedChange={setNewIndexUnique} />
                  <span className="text-[11px] text-muted">Unique</span>
                </div>
                <Button variant="primary" size="sm" onClick={() => void handleCreateIndex()}>
                  <Plus className="h-3.5 w-3.5" /> Create Index
                </Button>
              </div>
            )}
          </div>
        ) : mongoTab === "aggregate" ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-foreground">Aggregation Pipeline</span>
                <div className="flex rounded border border-border p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setAggMode("builder")}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium",
                      aggMode === "builder"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted hover:text-foreground",
                    )}
                  >
                    Stage Builder
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        setPipelineJson(JSON.stringify(buildPipelineFromStages(aggStages), null, 2));
                      } catch {
                        /* keep existing */
                      }
                      setAggMode("raw");
                    }}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium",
                      aggMode === "raw"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted hover:text-foreground",
                    )}
                  >
                    Raw JSON
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {aggMode === "builder" && (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      syncStagesToJson([
                        ...aggStages,
                        {
                          id: `s-${Date.now()}`,
                          operator: "$match",
                          bodyJson: AGG_TEMPLATES.$match,
                          enabled: true,
                        },
                      ])
                    }
                  >
                    <Plus className="h-3 w-3" /> Add Stage
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="xs"
                  disabled={aggLoading}
                  onClick={() => void handleRunAggregation(true)}
                  title="Explain pipeline executionStats"
                >
                  <Sparkles className="h-3.5 w-3.5" /> Explain
                </Button>
                {aggDocs && aggDocs.length > 0 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleExportAggResults()}
                  >
                    <Download className="h-3.5 w-3.5" /> Export JSON
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="xs"
                  disabled={aggLoading}
                  onClick={() => void handleRunAggregation(false)}
                >
                  {aggLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  Run Pipeline
                </Button>
              </div>
            </div>

            {aggMode === "builder" ? (
              <div className="space-y-2">
                {aggStages.map((stage, idx) => (
                  <div
                    key={stage.id}
                    className={cn(
                      "rounded border border-border bg-surface p-2",
                      !stage.enabled && "opacity-55",
                    )}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Switch
                          checked={stage.enabled}
                          onCheckedChange={(enabled) =>
                            syncStagesToJson(
                              aggStages.map((s) => (s.id === stage.id ? { ...s, enabled } : s)),
                            )
                          }
                        />
                        <span className="text-[10px] font-semibold text-muted">Stage {idx + 1}</span>
                        <Select
                          size="xs"
                          className="w-32"
                          value={stage.operator}
                          onValueChange={(op) =>
                            syncStagesToJson(
                              aggStages.map((s) =>
                                s.id === stage.id
                                  ? { ...s, operator: op, bodyJson: AGG_TEMPLATES[op] ?? "{}" }
                                  : s,
                              ),
                            )
                          }
                          options={Object.keys(AGG_TEMPLATES).map((op) => ({
                            value: op,
                            label: op,
                          }))}
                        />
                      </div>
                      <div className="flex items-center gap-0.5">
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={idx === 0}
                          onClick={() => {
                            const copy = [...aggStages];
                            [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
                            syncStagesToJson(copy);
                          }}
                          title="Move up"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={idx === aggStages.length - 1}
                          onClick={() => {
                            const copy = [...aggStages];
                            [copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]];
                            syncStagesToJson(copy);
                          }}
                          title="Move down"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            syncStagesToJson(aggStages.filter((s) => s.id !== stage.id))
                          }
                          title="Remove stage"
                        >
                          <Trash2 className="h-3 w-3 text-danger" />
                        </Button>
                      </div>
                    </div>
                    <Textarea
                      value={stage.bodyJson}
                      onChange={(e) =>
                        syncStagesToJson(
                          aggStages.map((s) =>
                            s.id === stage.id ? { ...s, bodyJson: e.target.value } : s,
                          ),
                        )
                      }
                      rows={3}
                      className="text-xs"
                      spellCheck={false}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <Textarea
                value={pipelineJson}
                onChange={(e) => setPipelineJson(e.target.value)}
                rows={6}
                className="text-xs"
                spellCheck={false}
              />
            )}

            {aggError && (
              <div className="rounded border border-danger/40 bg-danger/10 p-2 text-danger">
                {aggError}
              </div>
            )}
            {aggExplain && (
              <div className="min-h-0 flex-1 space-y-2 overflow-auto">
                <div className="text-[11px] font-semibold text-primary">
                  Execution Stats (Explain)
                </div>
                <div className="rounded border border-border bg-surface p-2">
                  <JsonTreeView value={aggExplain} defaultExpandDepth={2} />
                </div>
              </div>
            )}
            {aggDocs && (
              <div className="min-h-0 flex-1 space-y-2 overflow-auto">
                <div className="text-[11px] text-muted">
                  Returned {aggDocs.length} document(s)
                </div>
                {aggDocs.map((doc, idx) => (
                  <div key={idx} className="rounded border border-border bg-surface p-2">
                    <JsonTreeView value={doc} defaultExpandDepth={2} />
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : mongoTab === "stats" ? (
          <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">Collection Statistics</span>
              <Button
                variant="outline"
                size="xs"
                disabled={statsLoading}
                onClick={() => void loadStats()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${statsLoading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>
            {collStats ? (
              <div className="rounded border border-border bg-surface p-3">
                <JsonTreeView value={collStats} defaultExpandDepth={2} />
              </div>
            ) : (
              <div className="text-muted">Loading stats...</div>
            )}
          </div>
        ) : (
        <>
        {/* Results */}
        <div className="relative min-h-0 flex-1 overflow-auto">
          {queryError ? (
            <div className="m-3 flex items-start gap-2 rounded border border-danger/40 bg-danger/10 p-2.5 text-danger">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="wrap-break-word">{queryError}</span>
            </div>
          ) : !result ? (
            <div className="flex h-full items-center justify-center gap-2 text-muted">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading documents…
            </div>
          ) : result.docs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-muted">
              No documents match this query.
            </div>
          ) : viewMode === "tree" ? (
            <VirtualizedDocumentList
              docs={result.docs}
              page={page}
              pageSize={pageSize}
              loading={loading}
              readOnly={readOnly}
              onOpen={(doc) => void openDoc(doc)}
              onCopy={(doc) => void copyDocument(doc)}
              onDelete={(doc) => handleDeleteDocument(doc)}
            />
          ) : (
            <DocumentsTable
              docs={result.docs}
              offset={page * pageSize}
              dimmed={loading}
              onOpen={(doc) => void openDoc(doc)}
            />
          )}
        </div>

        {/* Pager */}
        <div className="flex items-center gap-2 border-t border-border bg-surface px-3 py-1.5 text-[11px] text-muted">
          <span>
            {result && result.docs.length
              ? `${fmtCount(firstRow)}–${fmtCount(lastRow)}`
              : "0"}
            {totalCount != null ? ` of ${fmtCount(totalCount)}` : ""}
            {totalCount == null && result && " (count unavailable)"}
          </span>
          {result && <span>· {result.elapsedMs} ms</span>}
          <div className="flex-1" />
          <span>Page size</span>
          <Select
            size="xs"
            value={String(pageSize)}
            onValueChange={(v) => {
              setPageSize(Number(v));
              setPage(0);
            }}
            options={PAGE_SIZES.map((n) => ({
              value: String(n),
              label: String(n),
            }))}
            className="w-16"
            aria-label="Page size"
          />
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="xs"
              disabled={page === 0 || loading}
              onClick={() => setPage(0)}
              title="First page"
            >
              <ChevronsLeft className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={page === 0 || loading}
              onClick={() => setPage((p) => p - 1)}
              title="Previous page"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <span className="px-1 tabular-nums text-foreground">
              {page + 1}
              {pageCount != null && ` / ${fmtCount(pageCount)}`}
            </span>
            <Button
              variant="ghost"
              size="xs"
              disabled={!hasNext || loading}
              onClick={() => setPage((p) => p + 1)}
              title="Next page"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={pageCount == null || page + 1 >= pageCount || loading}
              onClick={() => pageCount != null && setPage(pageCount - 1)}
              title="Last page"
            >
              <ChevronsRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        </>
        )}
      </div>

      {editor && (
        <JsonEditorDialog
          title={
            editor.kind === "insert"
              ? "Insert document"
              : editor.kind === "view"
                ? "View document"
                : "Edit document"
          }
          subtitle={`${database}.${collection}${
            editor.kind !== "insert"
              ? ` · _id: ${previewJson(editor.doc._id ?? null, 80)}`
              : ""
          }`}
          initialText={
            editor.kind === "insert" ? NEW_DOCUMENT : formatJson(editor.doc)
          }
          initialMode={editor.kind === "insert" ? "text" : "tree"}
          readOnly={editor.kind === "view"}
          isDark={isDark}
          saveLabel={editor.kind === "insert" ? "Insert" : "Save"}
          onSave={
            editor.kind === "insert"
              ? handleInsertDocument
              : editor.kind === "edit"
                ? (value) => handleSaveDocument(editor.doc, value)
                : undefined
          }
          onClose={() => setEditor(null)}
        />
      )}
    </div>
  );
}

function DocumentCard({
  doc,
  index,
  readOnly,
  onOpen,
  onCopy,
  onDelete,
}: {
  doc: JsonObject;
  index: number;
  readOnly: boolean;
  onOpen: () => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  const hasId = "_id" in doc && doc._id !== undefined;
  const canEdit = !readOnly && hasId;
  return (
    <div className="group rounded-md border border-border bg-surface">
      <div
        className="flex items-center gap-2 border-b border-border/70 px-2.5 py-1 text-[11px] text-muted"
        onDoubleClick={onOpen}
      >
        <span className="tabular-nums">#{fmtCount(index)}</span>
        {hasId && (
          <span className="truncate text-foreground/80">
            {previewJson(doc._id, 80)}
          </span>
        )}
        <div className="flex-1" />
        <div className="flex gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
          <Button
            variant="ghost"
            size="xs"
            disabled={!readOnly && !hasId}
            onClick={onOpen}
            title={
              readOnly
                ? "View"
                : hasId
                  ? "Edit"
                  : "Document has no _id (remove _id: 0 from projection to edit)"
            }
          >
            {readOnly ? (
              <Eye className="h-3 w-3" />
            ) : (
              <Pencil className="h-3 w-3" />
            )}
            {readOnly ? "View" : "Edit"}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={onCopy}
            title="Copy as JSON"
          >
            <Copy className="h-3 w-3" />
          </Button>
          {!readOnly && (
            <Button
              variant="ghost"
              size="xs"
              disabled={!canEdit}
              onClick={onDelete}
              title={
                hasId
                  ? "Delete document"
                  : "Document has no _id (remove _id: 0 from projection to delete)"
              }
            >
              <Trash2 className="h-3 w-3 text-danger" />
            </Button>
          )}
        </div>
      </div>
      <div className="px-1.5 py-1">
        <JsonTreeView value={doc} defaultExpandDepth={1} />
      </div>
    </div>
  );
}

function VirtualizedDocumentList({
  docs,
  page,
  pageSize,
  loading,
  readOnly,
  onOpen,
  onCopy,
  onDelete,
}: {
  docs: JsonObject[];
  page: number;
  pageSize: number;
  loading: boolean;
  readOnly: boolean;
  onOpen: (doc: JsonObject) => void;
  onCopy: (doc: JsonObject) => void;
  onDelete: (doc: JsonObject) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: docs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 136,
    overscan: 6,
  });

  return (
    <div ref={scrollRef} className={cn("h-full overflow-auto p-3", loading && "opacity-60")}>
      <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
        {virtualizer.getVirtualItems().map((vItem) => {
          const idx = vItem.index;
          const doc = docs[idx];
          return (
            <div
              key={`${page}-${idx}-${previewJson(doc._id ?? idx, 64)}`}
              data-index={idx}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vItem.start}px)`,
              }}
              className="pb-2"
            >
              <DocumentCard
                doc={doc}
                index={page * pageSize + idx + 1}
                readOnly={readOnly}
                onOpen={() => onOpen(doc)}
                onCopy={() => onCopy(doc)}
                onDelete={() => onDelete(doc)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DocumentsTable({
  docs,
  offset,
  dimmed,
  onOpen,
}: {
  docs: JsonObject[];
  offset: number;
  dimmed: boolean;
  onOpen: (doc: JsonObject) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const columns = useMemo(() => {
    const seen = new Set<string>();
    const cols: string[] = [];
    for (const d of docs) {
      for (const k of Object.keys(d)) {
        if (!seen.has(k)) {
          seen.add(k);
          cols.push(k);
        }
      }
    }
    cols.sort((a, b) => (a === "_id" ? -1 : b === "_id" ? 1 : 0));
    return cols.slice(0, MAX_TABLE_COLUMNS);
  }, [docs]);

  const virtualizer = useVirtualizer({
    count: docs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 25,
    overscan: 20,
  });

  const vItems = virtualizer.getVirtualItems();
  const paddingTop = vItems.length > 0 ? vItems[0].start : 0;
  const paddingBottom =
    vItems.length > 0
      ? Math.max(0, virtualizer.getTotalSize() - vItems[vItems.length - 1].end)
      : 0;

  return (
    <div ref={scrollRef} className="h-full overflow-auto">
      <table
        className={cn(
          "min-w-full border-collapse text-[11px]",
          dimmed && "opacity-60",
        )}
      >
        <thead className="sticky top-0 z-1 bg-surface">
          <tr>
            <th className="border-b border-r border-border px-2 py-1 text-right font-medium text-muted">
              #
            </th>
            {columns.map((c) => (
              <th
                key={c}
                className="whitespace-nowrap border-b border-r border-border px-2 py-1 text-left font-semibold text-foreground"
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {paddingTop > 0 && (
            <tr>
              <td colSpan={columns.length + 1} style={{ height: `${paddingTop}px` }} />
            </tr>
          )}
          {vItems.map((vRow) => {
            const i = vRow.index;
            const doc = docs[i];
            return (
              <tr
                key={i}
                onDoubleClick={() => onOpen(doc)}
                className="cursor-default odd:bg-background even:bg-surface/50 hover:bg-primary/5"
                title="Double-click to open"
              >
                <td className="border-b border-r border-border px-2 py-0.5 text-right text-muted tabular-nums">
                  {offset + i + 1}
                </td>
                {columns.map((c) => (
                  <td
                    key={c}
                    className="max-w-[320px] truncate whitespace-nowrap border-b border-r border-border px-2 py-0.5"
                  >
                    {c in doc ? (
                      <CellValue value={doc[c]} />
                    ) : (
                      <span className="text-muted/50">—</span>
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
          {paddingBottom > 0 && (
            <tr>
              <td colSpan={columns.length + 1} style={{ height: `${paddingBottom}px` }} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function CellValue({ value }: { value: JsonValue }) {
  const text = previewJson(value, 160);
  const color =
    value === null
      ? "text-[var(--json-null)] italic"
      : typeof value === "string"
        ? "text-[var(--json-string)]"
        : typeof value === "number"
          ? "text-[var(--json-number)]"
          : typeof value === "boolean"
            ? "text-[var(--json-bool)]"
            : isPlainObject(value) &&
                Object.keys(value).length === 1 &&
                Object.keys(value)[0].startsWith("$")
              ? "text-[var(--json-ext)]"
              : "text-muted";
  return <span className={color}>{value === null ? "null" : text}</span>;
}
