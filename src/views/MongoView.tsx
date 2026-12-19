import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleAlert,
  Copy,
  Database,
  Eye,
  Folder,
  ListTree,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { JsonEditorDialog } from "../components/Json/JsonEditorDialog";
import { JsonTreeView } from "../components/Json/JsonTreeView";
import { Button, Input, Select } from "../components/ui/primitives";
import {
  api,
  type DatabaseInfo,
  type MongoCollectionInfo,
} from "../lib/bindings";
import { cn } from "../lib/cn";
import { formatBytes } from "../lib/format";
import {
  formatJson,
  isPlainObject,
  previewJson,
  type JsonObject,
  type JsonValue,
} from "../lib/json";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

const PAGE_SIZES = [20, 50, 100, 200, 500];
const MAX_TABLE_COLUMNS = 40;
const NEW_DOCUMENT = '{\n  "name": "example"\n}';

type CollectionsState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; items: MongoCollectionInfo[] };

interface SelectedCollection {
  database: string;
  collection: string;
}

interface DocsPage {
  docs: JsonObject[];
  totalCount: number | null;
  elapsedMs: number;
}

type EditorState =
  | { kind: "edit"; doc: JsonObject }
  | { kind: "view"; doc: JsonObject }
  | { kind: "insert" };

const errorText = (err: unknown) =>
  typeof err === "object" && err && "message" in err
    ? String(err.message)
    : String(err);

const fmtCount = (n: number) => n.toLocaleString();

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
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const readOnly = session?.readOnly ?? false;

  // ─── Databases & collections (sidebar) ─────────────────────────────────────
  const [databases, setDatabases] = useState<DatabaseInfo[]>([]);
  const [dbLoading, setDbLoading] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collections, setCollections] = useState<
    Record<string, CollectionsState>
  >({});
  const [sidebarFilter, setSidebarFilter] = useState("");
  const [selected, setSelected] = useState<SelectedCollection | null>(null);
  const autoExpandedRef = useRef(false);
  // Mirrors for callbacks, so side effects never run inside a state updater.
  const collectionsRef = useRef(collections);
  collectionsRef.current = collections;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const loadCollections = useCallback(
    async (db: string) => {
      setCollections((c) => ({ ...c, [db]: { status: "loading" } }));
      try {
        const list = await api.mongoListCollections(tab.sessionId, db);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setCollections((c) => ({
          ...c,
          [db]: { status: "ready", items: list },
        }));
      } catch (err) {
        setCollections((c) => ({
          ...c,
          [db]: { status: "error", error: errorText(err) },
        }));
      }
    },
    [tab.sessionId],
  );

  const toggleDb = useCallback(
    (db: string, forceOpen = false) => {
      setExpanded((e) => ({ ...e, [db]: forceOpen || !e[db] }));
      if (!collectionsRef.current[db]) void loadCollections(db);
    },
    [loadCollections],
  );

  const loadDatabases = useCallback(async () => {
    setDbLoading(true);
    setDbError(null);
    try {
      const list = await api.listDatabases(tab.sessionId);
      setDatabases(list);
      // Re-list collections of the databases currently open.
      for (const [db, open] of Object.entries(expandedRef.current)) {
        if (open) void loadCollections(db);
      }
      // First load: open the database named in the connection settings (if any),
      // but list every database the user can see.
      if (!autoExpandedRef.current) {
        autoExpandedRef.current = true;
        const preferred =
          tab.database ||
          list.find((d) => d.isDefault && d.name !== "admin")?.name ||
          null;
        if (preferred && list.some((d) => d.name === preferred))
          toggleDb(preferred, true);
      }
    } catch (err) {
      setDbError(errorText(err));
    } finally {
      setDbLoading(false);
    }
  }, [tab.sessionId, tab.database, loadCollections, toggleDb]);

  useEffect(() => {
    void loadDatabases();
  }, [loadDatabases]);

  const filterLower = sidebarFilter.trim().toLowerCase();

  // ─── Documents ─────────────────────────────────────────────────────────────
  const [filterJson, setFilterJson] = useState("{}");
  const [sortJson, setSortJson] = useState("");
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(0);
  const [viewMode, setViewMode] = useState<"tree" | "table">("tree");
  const [result, setResult] = useState<DocsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);

  // Inputs are read through refs: typing must not run a find + count per keystroke.
  const queryRef = useRef({ filterJson, sortJson });
  queryRef.current = { filterJson, sortJson };
  const loadSeq = useRef(0);
  const [queryVersion, setQueryVersion] = useState(0);
  /** Query (collection + filter) whose total is already known: paging it skips the count. */
  const countedRef = useRef<{ key: string; total: number | null } | null>(null);

  const loadDocuments = useCallback(async () => {
    if (!selected) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setQueryError(null);
    const filter = queryRef.current.filterJson.trim() || "{}";
    const countKey = JSON.stringify([
      selected.database,
      selected.collection,
      filter,
    ]);
    const counted =
      countedRef.current?.key === countKey ? countedRef.current : null;
    try {
      const res = await api.mongoFindDocuments(tab.sessionId, {
        database: selected.database,
        collection: selected.collection,
        filterJson: filter,
        sortJson: queryRef.current.sortJson.trim() || null,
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
        `${selected.database}.${selected.collection}: ${docs.length} docs (${res.elapsedMs}ms)`,
      );
    } catch (err) {
      if (seq === loadSeq.current) {
        setResult(null);
        setQueryError(errorText(err));
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [tab.sessionId, selected, page, pageSize, setStatusMessage]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments, queryVersion]);

  const runQuery = () => {
    countedRef.current = null; // explicit Find: refresh the total too
    setPage(0);
    setQueryVersion((v) => v + 1);
  };

  const selectCollection = (database: string, collection: string) => {
    if (selected?.database === database && selected.collection === collection)
      return;
    setSelected({ database, collection });
    setPage(0);
    setResult(null);
    setFilterJson("{}");
    setSortJson("");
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
  const idFilter = (doc: JsonObject) => JSON.stringify({ _id: doc._id });

  const handleSaveDocument = async (original: JsonObject, value: JsonValue) => {
    if (!selected) return;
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
      selected.database,
      selected.collection,
      idFilter(original),
      JSON.stringify(value),
    );
    setEditor(null);
    pushToast({
      kind: "success",
      title: modified ? "Document updated" : "No changes saved",
      detail: `_id: ${previewJson(original._id ?? null)}`,
    });
    await loadDocuments();
  };

  const handleInsertDocument = async (value: JsonValue) => {
    if (!selected) return;
    if (!isPlainObject(value))
      throw new Error("A MongoDB document must be a JSON object");
    const insertedId = await api.mongoInsertDocument(
      tab.sessionId,
      selected.database,
      selected.collection,
      JSON.stringify(value),
    );
    setEditor(null);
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
    void loadCollections(selected.database);
  };

  const handleDeleteDocument = (doc: JsonObject) => {
    if (!selected) return;
    const target = { ...selected };
    const idText = previewJson(doc._id ?? null);
    requestDangerConfirm({
      title: "Delete document?",
      description: `This permanently deletes the document from ${target.database}.${target.collection}.`,
      connectionId: tab.connectionId,
      connectionName: session?.connectionName,
      connectionColor: session?.color ?? null,
      databaseName: target.database,
      environment: session?.environment,
      readOnly,
      confirmLabel: "Delete",
      warnings: [
        {
          kind: "DELETE",
          line: 0,
          reason: "deleteOne will remove this document; it cannot be undone.",
          statementPreview: `db.${target.collection}.deleteOne({ _id: ${idText} })`,
          targetObject: target.collection,
        },
      ],
      onConfirm: () => {
        void (async () => {
          try {
            await api.mongoDeleteDocument(
              tab.sessionId,
              target.database,
              target.collection,
              idFilter(doc),
            );
            countedRef.current = null;
            pushToast({
              kind: "success",
              title: "Document deleted",
              detail: `_id: ${idText}`,
            });
            await loadDocuments();
            void loadCollections(target.database);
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
    if (!selected || !("_id" in doc)) return doc;
    try {
      const res = await api.mongoFindDocuments(tab.sessionId, {
        database: selected.database,
        collection: selected.collection,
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
      <PanelGroup direction="horizontal">
        <Panel defaultSize={22} minSize={14}>
          <div className="flex h-full flex-col border-r border-border bg-surface">
            <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
              <span className="flex items-center gap-1.5 font-semibold text-foreground">
                <Database className="h-3.5 w-3.5 text-emerald-500" />
                Databases
                {databases.length > 0 && (
                  <span className="font-normal text-muted">
                    ({databases.length})
                  </span>
                )}
              </span>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void loadDatabases()}
                disabled={dbLoading}
                title="Refresh databases & collections"
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", dbLoading && "animate-spin")}
                />
              </Button>
            </div>
            <div className="border-b border-border p-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
                <Input
                  value={sidebarFilter}
                  onChange={(e) => setSidebarFilter(e.target.value)}
                  placeholder="Filter databases / collections"
                  className="h-6 pl-6 text-[11px]"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-1">
              {dbError && (
                <div className="m-1 rounded border border-danger/40 bg-danger/10 p-2 text-danger">
                  {dbError}
                </div>
              )}
              {databases.map((db) => {
                const state = collections[db.name];
                const open = !!expanded[db.name];
                const items = state?.status === "ready" ? state.items : [];
                const dbMatches =
                  !filterLower || db.name.toLowerCase().includes(filterLower);
                const visibleItems =
                  filterLower && !dbMatches
                    ? items.filter((c) =>
                        c.name.toLowerCase().includes(filterLower),
                      )
                    : items;
                if (filterLower && !dbMatches && visibleItems.length === 0)
                  return null;
                // A filter hit inside a collapsed (but already loaded) database shows too.
                const showChildren = open || (!!filterLower && !dbMatches);
                return (
                  <div key={db.name}>
                    <div
                      onClick={() => toggleDb(db.name)}
                      className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 hover:bg-surface-muted"
                    >
                      {open ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-muted" />
                      )}
                      <Database className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                      <span
                        className={cn(
                          "truncate text-foreground",
                          db.isDefault && "font-semibold",
                        )}
                        title={
                          db.isDefault
                            ? `${db.name} (connection default)`
                            : db.name
                        }
                      >
                        {db.name}
                      </span>
                      <span className="ml-auto shrink-0 pl-1 text-[10px] text-muted">
                        {state?.status === "loading" ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : db.sizeBytes != null ? (
                          formatBytes(db.sizeBytes)
                        ) : null}
                      </span>
                    </div>
                    {showChildren && (
                      <div className="ml-3 border-l border-border pl-1">
                        {state?.status === "error" && (
                          <div
                            className="px-2 py-1 text-danger"
                            title={state.error}
                          >
                            {state.error}
                          </div>
                        )}
                        {state?.status === "ready" && items.length === 0 && (
                          <div className="px-2 py-1 italic text-muted">
                            No collections
                          </div>
                        )}
                        {visibleItems.map((c) => {
                          const active =
                            selected?.database === db.name &&
                            selected.collection === c.name;
                          return (
                            <div
                              key={c.name}
                              onClick={() => selectCollection(db.name, c.name)}
                              className={cn(
                                "flex cursor-pointer items-center justify-between gap-1 rounded px-2 py-1",
                                active
                                  ? "bg-primary/15 font-semibold text-primary"
                                  : "text-foreground hover:bg-surface-muted",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                                <span className="truncate">{c.name}</span>
                              </span>
                              {c.documentCount != null && (
                                <span className="shrink-0 text-[10px] text-muted">
                                  {fmtCount(c.documentCount)}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </Panel>

        <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />

        <Panel minSize={45}>
          {!selected ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
              <Database className="h-8 w-8 opacity-40" />
              <span>
                Select a collection from the database list to browse its
                documents.
              </span>
            </div>
          ) : (
            <div className="flex h-full flex-col">
              {/* Query bar */}
              <div className="space-y-1.5 border-b border-border bg-surface px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="truncate font-semibold text-foreground">
                    <span className="text-muted">{selected.database}.</span>
                    {selected.collection}
                  </span>
                  <div className="flex-1" />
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
                  {!readOnly && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setEditor({ kind: "insert" })}
                    >
                      <Plus className="h-3.5 w-3.5" /> Insert
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-9 shrink-0 font-medium text-muted">
                    Filter
                  </span>
                  <Input
                    value={filterJson}
                    onChange={(e) => setFilterJson(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") runQuery();
                    }}
                    className="flex-1 font-mono"
                    placeholder='{"status": "active", "age": {"$gt": 18}}'
                    spellCheck={false}
                  />
                  <span className="shrink-0 font-medium text-muted">Sort</span>
                  <Input
                    value={sortJson}
                    onChange={(e) => setSortJson(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") runQuery();
                    }}
                    className="w-48 font-mono"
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
                  {(filterJson.trim() !== "{}" || sortJson.trim() !== "") && (
                    <Button
                      variant="ghost"
                      size="xs"
                      title="Reset filter & sort"
                      onClick={() => {
                        setFilterJson("{}");
                        setSortJson("");
                        queryRef.current = { filterJson: "{}", sortJson: "" };
                        runQuery();
                      }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {/* Results */}
              <div className="relative min-h-0 flex-1 overflow-auto">
                {queryError ? (
                  <div className="m-3 flex items-start gap-2 rounded border border-danger/40 bg-danger/10 p-2.5 text-danger">
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="wrap-break-word">{queryError}</span>
                  </div>
                ) : !result ? (
                  <div className="flex h-full items-center justify-center gap-2 text-muted">
                    <Loader2 className="h-4 w-4 animate-spin" /> Loading
                    documents…
                  </div>
                ) : result.docs.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-muted">
                    No documents match this query.
                  </div>
                ) : viewMode === "tree" ? (
                  <div className={cn("space-y-2 p-3", loading && "opacity-60")}>
                    {result.docs.map((doc, idx) => (
                      <DocumentCard
                        key={`${page}-${idx}-${previewJson(doc._id ?? idx, 64)}`}
                        doc={doc}
                        index={page * pageSize + idx + 1}
                        readOnly={readOnly}
                        onOpen={() => void openDoc(doc)}
                        onCopy={() => void copyDocument(doc)}
                        onDelete={() => handleDeleteDocument(doc)}
                      />
                    ))}
                  </div>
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
                    disabled={
                      pageCount == null || page + 1 >= pageCount || loading
                    }
                    onClick={() => pageCount != null && setPage(pageCount - 1)}
                    title="Last page"
                  >
                    <ChevronsRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          )}
        </Panel>
      </PanelGroup>

      {editor && selected && (
        <JsonEditorDialog
          title={
            editor.kind === "insert"
              ? "Insert document"
              : editor.kind === "view"
                ? "View document"
                : "Edit document"
          }
          subtitle={`${selected.database}.${selected.collection}${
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
  return (
    <div className="group rounded-md border border-border bg-surface">
      <div
        className="flex items-center gap-2 border-b border-border/70 px-2.5 py-1 text-[11px] text-muted"
        onDoubleClick={onOpen}
      >
        <span className="tabular-nums">#{fmtCount(index)}</span>
        {"_id" in doc && (
          <span className="truncate font-mono text-foreground/80">
            {previewJson(doc._id, 80)}
          </span>
        )}
        <div className="flex-1" />
        <div className="flex gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
          <Button
            variant="ghost"
            size="xs"
            onClick={onOpen}
            title={readOnly ? "View" : "Edit"}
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
              onClick={onDelete}
              title="Delete document"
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

  return (
    <table
      className={cn(
        "min-w-full border-collapse font-mono text-[11px]",
        dimmed && "opacity-60",
      )}
    >
      <thead className="sticky top-0 z-1 bg-surface">
        <tr>
          <th className="border-b border-r border-border px-2 py-1 text-right font-sans font-medium text-muted">
            #
          </th>
          {columns.map((c) => (
            <th
              key={c}
              className="whitespace-nowrap border-b border-r border-border px-2 py-1 text-left font-sans font-semibold text-foreground"
            >
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {docs.map((doc, i) => (
          <tr
            key={i}
            onDoubleClick={() => onOpen(doc)}
            className="cursor-default odd:bg-background even:bg-surface/50 hover:bg-primary/5"
            title="Double-click to open"
          >
            <td className="border-b border-r border-border px-2 py-0.5 text-right font-sans text-muted tabular-nums">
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
        ))}
      </tbody>
    </table>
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
