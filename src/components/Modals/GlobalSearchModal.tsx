import { Database, Loader2, Search, Square, Table2, Wrench } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select } from "../ui/primitives";
import { api } from "../../lib/bindings";
import { errorText } from "../../lib/format";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

interface SchemaHit {
  kind: "table" | "column";
  schema: string | null;
  table: string;
  column?: string;
  dataType?: string;
  isPrimaryKey?: boolean;
}

interface DataHit {
  schema: string | null;
  table: string;
  column: string;
  matchedValue: string;
  matchCount: number;
}

export function GlobalSearchModal() {
  const open = useUiStore((s) => s.globalSearchOpen);
  const setOpen = useUiStore((s) => s.setGlobalSearchOpen);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const schemaBySession = useSchemaStore((s) => s.bySession);
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);

  const sqlSessions = useMemo(
    () =>
      Object.values(activeSessions).filter(
        (s) => s.engine !== "redis" && s.engine !== "mongoDb",
      ),
    [activeSessions],
  );

  const [sessionId, setSessionId] = useState("");
  const [mode, setMode] = useState<"schema" | "data">("schema");
  const [query, setQuery] = useState("");
  const [dataSchema, setDataSchema] = useState("");
  const [searchingData, setSearchingData] = useState(false);
  const [dataProgress, setDataProgress] = useState("");
  const [dataHits, setDataHits] = useState<DataHit[]>([]);
  const [dataError, setDataError] = useState<string | null>(null);
  const activeExecIdRef = useRef<string | null>(null);

  const cancelActiveSearch = () => {
    const id = activeExecIdRef.current;
    if (id) {
      activeExecIdRef.current = null;
      void api.cancelExecution(id).catch(() => false);
    }
  };

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      cancelActiveSearch();
      return;
    }
    if (!justOpened) return;
    const initial =
      (selectedSessionId && sqlSessions.some((s) => s.sessionId === selectedSessionId)
        ? selectedSessionId
        : sqlSessions[0]?.sessionId) ?? "";
    setSessionId(initial);
    setDataSchema(schemaBySession[initial]?.schemas[0]?.name ?? "");
    setDataError(null);
  }, [open, selectedSessionId, sqlSessions, schemaBySession]);

  useEffect(() => () => cancelActiveSearch(), []);

  const session = activeSessions[sessionId];
  const meta = schemaBySession[sessionId];

  const schemaHits = useMemo<SchemaHit[]>(() => {
    const needle = query.trim().toLowerCase();
    if (!needle || !meta?.cache) return [];
    const out: SchemaHit[] = [];
    for (const tbl of meta.cache.tables) {
      if (tbl.name.toLowerCase().includes(needle)) {
        out.push({ kind: "table", schema: tbl.schema ?? null, table: tbl.name });
      }
      for (const col of tbl.columns) {
        if (
          col.name.toLowerCase().includes(needle) ||
          col.dataType.toLowerCase().includes(needle)
        ) {
          out.push({
            kind: "column",
            schema: tbl.schema ?? null,
            table: tbl.name,
            column: col.name,
            dataType: col.dataType,
            isPrimaryKey: col.isPrimaryKey,
          });
        }
        if (out.length >= 150) return out;
      }
      if (out.length >= 150) return out;
    }
    return out;
  }, [query, meta]);

  const runDataSearch = async () => {
    const needle = query.trim();
    if (!needle || !session) return;
    cancelActiveSearch();
    const execId = `gsearch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeExecIdRef.current = execId;
    setSearchingData(true);
    setDataError(null);
    setDataHits([]);
    setDataProgress("Starting scan...");

    try {
      await api.searchDatabaseData(
        {
          sessionId: session.sessionId,
          executionId: execId,
          schema: dataSchema || null,
          query: needle,
          maxTables: 60,
          maxHitsPerTable: 10,
        },
        (evt) => {
          if (activeExecIdRef.current !== execId) return;
          if (evt.event === "progress") {
            setDataProgress(
              `Scanning ${evt.data.scanned}/${evt.data.total}: ${evt.data.table}...`,
            );
          } else if (evt.event === "hit") {
            setDataHits((prev) => [
              ...prev,
              {
                schema: evt.data.schema ?? null,
                table: evt.data.table,
                column: evt.data.column,
                matchedValue: evt.data.matchedValue,
                matchCount: evt.data.matchCount,
              },
            ]);
          } else if (evt.event === "done") {
            setDataProgress(
              evt.data.cancelled
                ? `Cancelled after ${evt.data.scanned} table(s) — ${evt.data.hits} match(es)`
                : `Scanned ${evt.data.scanned} table(s) — ${evt.data.hits} match(es)`,
            );
          }
        },
      );
    } catch (err) {
      setDataError(errorText(err));
    } finally {
      if (activeExecIdRef.current === execId) {
        activeExecIdRef.current = null;
      }
      setSearchingData(false);
    }
  };

  if (!open) return null;

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title="Global Schema & Data Search"
      description="Search across all tables and columns, or scan table rows for a value across the schema."
      className="max-w-2xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-md border border-border p-0.5">
            {(
              [
                ["schema", "Schema Objects & Columns"],
                ["data", "Search Data Across Tables"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setMode(k)}
                className={`rounded px-2.5 py-1 font-medium ${
                  mode === k
                    ? "bg-primary text-primary-foreground"
                    : "text-muted hover:bg-surface-muted"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {sqlSessions.length > 0 && (
            <div className="ml-auto flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 text-muted" />
              <Select
                size="xs"
                aria-label="Session"
                className="w-44"
                value={sessionId}
                onValueChange={(v) => {
                  setSessionId(v);
                  setDataSchema(schemaBySession[v]?.schemas[0]?.name ?? "");
                }}
                options={sqlSessions.map((s) => ({
                  value: s.sessionId,
                  label: s.connectionName,
                }))}
              />
              {mode === "data" && (meta?.schemas.length ?? 0) > 0 && (
                <Select
                  size="xs"
                  aria-label="Schema scope"
                  className="w-32"
                  value={dataSchema || "__all__"}
                  onValueChange={(v) => setDataSchema(v === "__all__" ? "" : v)}
                  options={[
                    { value: "__all__", label: "All schemas" },
                    ...(meta?.schemas ?? []).map((sc) => ({ value: sc.name, label: sc.name })),
                  ]}
                />
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted" />
            <Input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && mode === "data") {
                  void runDataSearch();
                }
              }}
              placeholder={
                mode === "schema"
                  ? "Search table names, column names (e.g. tenant_id), or data types..."
                  : "Enter value to locate across tables (e.g. email, UUID, order code)..."
              }
              className="pl-8"
            />
          </div>
          {mode === "data" &&
            (searchingData ? (
              <Button variant="danger" size="sm" onClick={cancelActiveSearch}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <Square className="h-3 w-3" />
                Stop
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                disabled={!query.trim() || !session}
                onClick={() => void runDataSearch()}
              >
                <Search className="h-3.5 w-3.5" />
                Scan Tables
              </Button>
            ))}
        </div>

        {mode === "schema" ? (
          <div className="max-h-80 overflow-y-auto rounded border border-border">
            {!query.trim() ? (
              <div className="py-10 text-center text-muted">
                Type a table name, column name, or data type to search{" "}
                {meta?.cache?.tables.length ?? 0} cached tables.
              </div>
            ) : schemaHits.length === 0 ? (
              <div className="py-10 text-center text-muted">No matching tables or columns.</div>
            ) : (
              <div className="divide-y divide-border/60">
                {schemaHits.map((hit, idx) => (
                  <div
                    key={`${hit.schema ?? ""}.${hit.table}.${hit.column ?? ""}-${idx}`}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-surface-muted/60"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={hit.kind === "table" ? "dev" : "default"}>
                          {hit.kind}
                        </Badge>
                        <span className="truncate font-semibold text-foreground">
                          {hit.schema ? `${hit.schema}.${hit.table}` : hit.table}
                          {hit.column && (
                            <span className="text-primary">.{hit.column}</span>
                          )}
                        </span>
                        {hit.dataType && (
                          <span className="text-[10px] text-muted">{hit.dataType}</span>
                        )}
                        {hit.isPrimaryKey && <Badge variant="staging">PK</Badge>}
                      </div>
                    </div>
                    {session && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            openTableTab({
                              sessionId: session.sessionId,
                              connectionId: session.connectionId,
                              schema: hit.schema,
                              table: hit.table,
                            });
                            setOpen(false);
                          }}
                        >
                          <Table2 className="h-3 w-3" /> Data
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            openStructureTab({
                              sessionId: session.sessionId,
                              connectionId: session.connectionId,
                              schema: hit.schema,
                              table: hit.table,
                            });
                            setOpen(false);
                          }}
                        >
                          <Wrench className="h-3 w-3" /> Structure
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {dataProgress && <div className="text-[11px] text-muted">{dataProgress}</div>}
            {dataError && (
              <div className="rounded border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-danger">
                {dataError}
              </div>
            )}
            <div className="max-h-72 overflow-y-auto rounded border border-border">
              {dataHits.length === 0 ? (
                <div className="py-10 text-center text-muted">
                  {searchingData
                    ? "Scanning tables..."
                    : "Enter a value and click Scan Tables to find matching rows."}
                </div>
              ) : (
                <div className="divide-y divide-border/60">
                  {dataHits.map((hit, idx) => (
                    <button
                      key={`${hit.table}.${hit.column}-${idx}`}
                      type="button"
                      onClick={() => {
                        if (!session) return;
                        openTableTab({
                          sessionId: session.sessionId,
                          connectionId: session.connectionId,
                          schema: hit.schema,
                          table: hit.table,
                          initialFilters: [{ column: hit.column, expression: `~${query.trim()}` }],
                        });
                        setOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-surface-muted"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-foreground">
                          {hit.schema ? `${hit.schema}.${hit.table}` : hit.table}
                          <span className="text-primary">.{hit.column}</span>
                        </div>
                        <div className="truncate text-[11px] text-muted">
                          {hit.matchedValue}
                        </div>
                      </div>
                      <Badge variant="success">{hit.matchCount}+ row(s)</Badge>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
