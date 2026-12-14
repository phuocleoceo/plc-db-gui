import * as ContextMenu from "@radix-ui/react-context-menu";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Edit3,
  Eye,
  FileCode2,
  FolderOpen,
  Layers,
  Loader2,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api, type ConnectionConfig, type TableSummary } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { Badge, Button, Input } from "../ui/primitives";

export function ObjectTree() {
  const [search, setSearch] = useState("");
  const [expandedConnIds, setExpandedConnIds] = useState<Record<string, boolean>>({});
  const [expandedSchemas, setExpandedSchemas] = useState<Record<string, boolean>>({});

  const connections = useConnectionStore((s) => s.connections);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const connectingIds = useConnectionStore((s) => s.connectingIds);
  const connect = useConnectionStore((s) => s.connect);
  const disconnect = useConnectionStore((s) => s.disconnect);
  const deleteConnection = useConnectionStore((s) => s.deleteConnection);
  const selectSession = useConnectionStore((s) => s.selectSession);

  const schemaBySession = useSchemaStore((s) => s.bySession);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const loadTablesForSchema = useSchemaStore((s) => s.loadTablesForSchema);

  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);

  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);

  const needle = search.trim().toLowerCase();

  const handleConnect = async (conn: ConnectionConfig) => {
    const existing = Object.values(activeSessions).find((s) => s.connectionId === conn.id);
    if (existing) {
      selectSession(existing.sessionId);
      setExpandedConnIds((p) => ({ ...p, [conn.id]: !p[conn.id] }));
      return;
    }
    try {
      const session = await connect(conn.id);
      setExpandedConnIds((p) => ({ ...p, [conn.id]: true }));
      if (conn.engine === "redis") {
        openTab({
          kind: "redis",
          title: `${conn.name} (Redis)`,
          sessionId: session.sessionId,
          connectionId: conn.id,
        });
      } else if (conn.engine === "mongoDb") {
        openTab({
          kind: "mongo",
          title: `${conn.name} (MongoDB)`,
          sessionId: session.sessionId,
          connectionId: conn.id,
          database: conn.database ?? "admin",
        });
      } else {
        await loadSessionMetadata(session.sessionId);
        await restoreDrafts(session.sessionId, conn.id);
      }
      setStatusMessage(`Connected to ${conn.name}`);
    } catch (err) {
      setStatusMessage(`Connection failed: ${String(err)}`);
    }
  };

  const fuzzyMatch = (text: string) => {
    if (!needle) return true;
    const lower = text.toLowerCase();
    if (lower.includes(needle)) return true;
    let j = 0;
    for (let i = 0; i < lower.length && j < needle.length; i++) {
      if (lower[i] === needle[j]) j++;
    }
    return j === needle.length;
  };

  const handleShowDdl = async (
    sessionId: string,
    connectionId: string,
    table: TableSummary,
  ) => {
    try {
      const ddl = await api.getDdl(
        sessionId,
        table.kind === "view" ? "view" : "table",
        table.schema ?? null,
        table.name,
      );
      openQueryTab({
        sessionId,
        connectionId,
        title: `DDL: ${table.name}`,
        sql: ddl,
      });
    } catch (err) {
      setStatusMessage(`Failed to load DDL: ${String(err)}`);
    }
  };

  const envBadgeVariant = (env: ConnectionConfig["environment"]) => {
    if (env === "prod") return "prod";
    if (env === "staging") return "staging";
    return "dev";
  };

  const sortedConnections = useMemo(
    () => [...connections].sort((a, b) => a.name.localeCompare(b.name)),
    [connections],
  );

  return (
    <div className="flex h-full flex-col bg-surface select-none">
      {/* Sidebar Header */}
      <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">
          Explorer
        </span>
        <Button
          variant="primary"
          size="xs"
          onClick={() => openConnectionModal(null)}
          title="New Connection"
        >
          <Plus className="h-3.5 w-3.5" />
          New
        </Button>
      </div>

      {/* Fuzzy Search */}
      <div className="border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Fuzzy search tables & connections..."
            className="pl-7"
          />
        </div>
      </div>

      {/* Connection + Object Tree */}
      <div className="flex-1 overflow-y-auto p-1.5 text-xs">
        {sortedConnections.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-muted">
            <Database className="h-8 w-8 opacity-40" />
            <p className="text-xs">No saved connections yet.</p>
            <Button variant="outline" size="xs" onClick={() => openConnectionModal(null)}>
              Add Connection
            </Button>
          </div>
        ) : (
          sortedConnections.map((conn) => {
            const session = Object.values(activeSessions).find(
              (s) => s.connectionId === conn.id,
            );
            const isConnecting = Boolean(connectingIds[conn.id]);
            const isExpanded = Boolean(expandedConnIds[conn.id]);
            const meta = session ? schemaBySession[session.sessionId] : undefined;

            return (
              <div key={conn.id} className="mb-1">
                <ContextMenu.Root>
                  <ContextMenu.Trigger asChild>
                    <div
                      onClick={() => void handleConnect(conn)}
                      className={cn(
                        "flex cursor-pointer items-center justify-between gap-1 rounded px-1.5 py-1.5 hover:bg-surface-muted",
                        session && "font-medium text-foreground",
                      )}
                      style={
                        conn.color
                          ? { borderLeft: `3px solid ${conn.color}` }
                          : undefined
                      }
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isConnecting ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                        ) : session ? (
                          isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" />
                          )
                        ) : (
                          <Plug className="h-3.5 w-3.5 shrink-0 text-muted" />
                        )}
                        <Database
                          className={cn(
                            "h-3.5 w-3.5 shrink-0",
                            session ? "text-success" : "text-muted",
                          )}
                        />
                        <span className="truncate">{conn.name}</span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {conn.readOnly && <Badge variant="readonly">RO</Badge>}
                        <Badge variant={envBadgeVariant(conn.environment)}>
                          {conn.environment}
                        </Badge>
                      </div>
                    </div>
                  </ContextMenu.Trigger>

                  <ContextMenu.Portal>
                    <ContextMenu.Content className="z-50 min-w-44 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                      {!session ? (
                        <ContextMenu.Item
                          onSelect={() => void handleConnect(conn)}
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                        >
                          <PlugZap className="h-3.5 w-3.5 text-success" />
                          Connect
                        </ContextMenu.Item>
                      ) : (
                        <>
                          <ContextMenu.Item
                            onSelect={() =>
                              openQueryTab({
                                sessionId: session.sessionId,
                                connectionId: conn.id,
                              })
                            }
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                          >
                            <FileCode2 className="h-3.5 w-3.5 text-primary" />
                            New SQL Query
                          </ContextMenu.Item>
                          <ContextMenu.Item
                            onSelect={() => void loadSessionMetadata(session.sessionId, true)}
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            Refresh Metadata
                          </ContextMenu.Item>
                          <ContextMenu.Item
                            onSelect={() =>
                              openImportExportModal({
                                mode: "sqlFile",
                                sessionId: session.sessionId,
                              })
                            }
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                          >
                            <FolderOpen className="h-3.5 w-3.5" />
                            Run SQL File (Stream)
                          </ContextMenu.Item>
                          <ContextMenu.Item
                            onSelect={() => void disconnect(session.sessionId)}
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                          >
                            <Plug className="h-3.5 w-3.5 text-muted" />
                            Disconnect
                          </ContextMenu.Item>
                        </>
                      )}
                      <ContextMenu.Separator className="my-1 h-px bg-border" />
                      <ContextMenu.Item
                        onSelect={() => openConnectionModal(conn)}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        Edit Connection
                      </ContextMenu.Item>
                      <ContextMenu.Item
                        onSelect={() => void deleteConnection(conn.id)}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete Connection
                      </ContextMenu.Item>
                    </ContextMenu.Content>
                  </ContextMenu.Portal>
                </ContextMenu.Root>

                {/* Schemas & Tables under connected session */}
                {session && isExpanded && meta && (
                  <div className="ml-4 border-l border-border/70 pl-1.5">
                    {(meta.schemas.length > 0
                      ? meta.schemas.map((s) => s.name)
                      : ["default"]
                    ).map((schemaName) => {
                      const schemaKey = `${session.sessionId}:${schemaName}`;
                      const schemaOpen = expandedSchemas[schemaKey] ?? true;
                      const tables = (meta.tablesBySchema[schemaName] ?? []).filter((t) =>
                        fuzzyMatch(t.name),
                      );

                      return (
                        <div key={schemaKey} className="mt-0.5">
                          <div
                            onClick={() => {
                              setExpandedSchemas((p) => ({
                                ...p,
                                [schemaKey]: !schemaOpen,
                              }));
                              if (!meta.tablesBySchema[schemaName]) {
                                void loadTablesForSchema(
                                  session.sessionId,
                                  null,
                                  schemaName === "default" ? null : schemaName,
                                );
                              }
                            }}
                            className="flex cursor-pointer items-center gap-1 rounded px-1 py-1 text-[11px] font-medium text-muted hover:bg-surface-muted hover:text-foreground"
                          >
                            {schemaOpen ? (
                              <ChevronDown className="h-3 w-3" />
                            ) : (
                              <ChevronRight className="h-3 w-3" />
                            )}
                            <Layers className="h-3 w-3 text-primary/80" />
                            <span>{schemaName}</span>
                            <span className="ml-auto text-[10px] opacity-70">{tables.length}</span>
                          </div>

                          {schemaOpen && (
                            <div className="ml-3">
                              {tables.map((t) => (
                                <ContextMenu.Root key={`${t.schema ?? ""}.${t.name}`}>
                                  <ContextMenu.Trigger asChild>
                                    <div
                                      onDoubleClick={() =>
                                        openTableTab({
                                          sessionId: session.sessionId,
                                          connectionId: conn.id,
                                          schema: t.schema ?? null,
                                          table: t.name,
                                        })
                                      }
                                      onClick={() =>
                                        openTableTab({
                                          sessionId: session.sessionId,
                                          connectionId: conn.id,
                                          schema: t.schema ?? null,
                                          table: t.name,
                                        })
                                      }
                                      className="flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-foreground/90 hover:bg-surface-muted"
                                    >
                                      {t.kind === "view" ? (
                                        <Eye className="h-3 w-3 shrink-0 text-sky-500" />
                                      ) : (
                                        <Table2 className="h-3 w-3 shrink-0 text-muted" />
                                      )}
                                      <span className="truncate">{t.name}</span>
                                    </div>
                                  </ContextMenu.Trigger>

                                  <ContextMenu.Portal>
                                    <ContextMenu.Content className="z-50 min-w-44 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                                      <ContextMenu.Item
                                        onSelect={() =>
                                          openTableTab({
                                            sessionId: session.sessionId,
                                            connectionId: conn.id,
                                            schema: t.schema ?? null,
                                            table: t.name,
                                          })
                                        }
                                        className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        Select Top 100
                                      </ContextMenu.Item>
                                      <ContextMenu.Item
                                        onSelect={() =>
                                          openStructureTab({
                                            sessionId: session.sessionId,
                                            connectionId: conn.id,
                                            schema: t.schema ?? null,
                                            table: t.name,
                                          })
                                        }
                                        className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        View / Edit Structure
                                      </ContextMenu.Item>
                                      <ContextMenu.Item
                                        onSelect={() =>
                                          void handleShowDdl(session.sessionId, conn.id, t)
                                        }
                                        className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        Show DDL
                                      </ContextMenu.Item>
                                      <ContextMenu.Separator className="my-1 h-px bg-border" />
                                      <ContextMenu.Item
                                        onSelect={() =>
                                          openImportExportModal({
                                            mode: "export",
                                            sessionId: session.sessionId,
                                            schema: t.schema ?? null,
                                            table: t.name,
                                          })
                                        }
                                        className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        <Download className="h-3.5 w-3.5" />
                                        Export Data (Stream)
                                      </ContextMenu.Item>
                                      <ContextMenu.Item
                                        onSelect={() =>
                                          openImportExportModal({
                                            mode: "import",
                                            sessionId: session.sessionId,
                                            schema: t.schema ?? null,
                                            table: t.name,
                                          })
                                        }
                                        className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        Import Data (CSV/JSON/XLSX)
                                      </ContextMenu.Item>
                                      <ContextMenu.Item
                                        onSelect={() => void navigator.clipboard.writeText(t.name)}
                                        className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                                      >
                                        Copy Name
                                      </ContextMenu.Item>
                                      {!conn.readOnly && (
                                        <>
                                          <ContextMenu.Separator className="my-1 h-px bg-border" />
                                          <ContextMenu.Item
                                            onSelect={async () => {
                                              await api.truncateTable(
                                                session.sessionId,
                                                t.schema ?? null,
                                                t.name,
                                              );
                                              setStatusMessage(`Truncated ${t.name}`);
                                            }}
                                            className="cursor-pointer rounded px-2 py-1.5 text-warning hover:bg-warning/10"
                                          >
                                            Truncate Table
                                          </ContextMenu.Item>
                                          <ContextMenu.Item
                                            onSelect={async () => {
                                              await api.dropTable(
                                                session.sessionId,
                                                t.schema ?? null,
                                                t.name,
                                              );
                                              await loadSessionMetadata(session.sessionId, true);
                                              setStatusMessage(`Dropped ${t.name}`);
                                            }}
                                            className="cursor-pointer rounded px-2 py-1.5 text-danger hover:bg-danger/10"
                                          >
                                            Drop Table
                                          </ContextMenu.Item>
                                        </>
                                      )}
                                    </ContextMenu.Content>
                                  </ContextMenu.Portal>
                                </ContextMenu.Root>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
