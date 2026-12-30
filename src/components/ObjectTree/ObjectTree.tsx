import * as ContextMenu from "@radix-ui/react-context-menu";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Edit3,
  Eye,
  FileCode2,
  Folder,
  FolderOpen,
  Layers,
  Loader2,
  Network,
  PanelLeftClose,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type ActiveSessionInfo,
  type ConnectionConfig,
  type TableSummary,
} from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { errorText } from "../../lib/format";
import { isModKey } from "../../lib/shortcuts";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useDiagramStore } from "../../stores/useDiagramStore";
import { filterVisibleSchemas, useSchemaStore } from "../../stores/useSchemaStore";
import { useTransactionStore } from "../../stores/useTransactionStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { DIAGRAM_TABLE_MIME, serializeDraggedTable } from "../Diagram/dragData";
import {
  schemaNoun,
  SchemaPickerModal,
  type SchemaPickerTarget,
} from "../Modals/SchemaPickerModal";
import { Badge, Button, Input } from "../ui/primitives";

type FlatTreeNode =
  | {
      id: string;
      parentId: string | null;
      kind: "connection";
      depth: 0;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session?: ActiveSessionInfo;
      isConnecting: boolean;
      expanded: boolean;
      /** Shown / existing schemas; null when there is nothing to choose from. */
      schemaCounts: { shown: number; total: number } | null;
    }
  | {
      id: string;
      parentId: string;
      kind: "schema";
      depth: 1;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      expanded: boolean;
      tablesLoaded: boolean;
      tableCount: number;
    }
  | {
      id: string;
      parentId: string;
      kind: "table";
      depth: 2;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      table: TableSummary;
    };

function fuzzyMatchLower(targetLower: string, needleLower: string): boolean {
  if (!needleLower) return true;
  if (targetLower.includes(needleLower)) return true;
  let j = 0;
  for (let i = 0; i < targetLower.length && j < needleLower.length; i += 1) {
    if (targetLower[i] === needleLower[j]) j += 1;
  }
  return j === needleLower.length;
}

/** Lower-cased table names, computed once per loaded table list (not per filter/flatten). */
const lowerNamesCache = new WeakMap<TableSummary[], string[]>();
function lowerTableNames(tables: TableSummary[]): string[] {
  let names = lowerNamesCache.get(tables);
  if (!names) {
    names = tables.map((t) => t.name.toLowerCase());
    lowerNamesCache.set(tables, names);
  }
  return names;
}

const envBadgeVariant = (env: ConnectionConfig["environment"]) => {
  if (env === "prod") return "prod";
  if (env === "staging") return "staging";
  return "dev";
};

/** Memoized: takes no props, so AppShell re-renders never re-render the tree. */
export const ObjectTree = React.memo(function ObjectTree() {
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [expandedConnIds, setExpandedConnIds] = useState<Record<string, boolean>>({});
  const [expandedSchemas, setExpandedSchemas] = useState<Record<string, boolean>>({});
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const typeAheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: "",
    timer: null,
  });
  const listRef = useRef<HTMLDivElement>(null);
  /** Node under the last right-click; one list-level context menu serves every row. */
  const [contextNode, setContextNode] = useState<FlatTreeNode | null>(null);
  const [schemaPicker, setSchemaPicker] = useState<SchemaPickerTarget | null>(null);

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
  const clearSchemaSession = useSchemaStore((s) => s.clearSession);

  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openCollectionTab = useWorkspaceStore((s) => s.openCollectionTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const openDiagramTab = useWorkspaceStore((s) => s.openDiagramTab);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);

  const density = useUiStore((s) => s.density);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  // U-09: Debounce filter input ~130ms so typing on 10k tables stays < 16ms/keystroke
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim().toLowerCase()), 130);
    return () => clearTimeout(t);
  }, [search]);

  const sessionByConnId = useMemo(() => {
    const map = new Map<string, ActiveSessionInfo>();
    for (const s of Object.values(activeSessions)) {
      map.set(s.connectionId, s);
    }
    return map;
  }, [activeSessions]);

  const sortedConnections = useMemo(
    () => [...connections].sort((a, b) => a.name.localeCompare(b.name)),
    [connections],
  );

  // U-09: Flatten visible tree once at parent level into `FlatTreeNode[]` for virtualization
  const flatNodes = useMemo<FlatTreeNode[]>(() => {
    const out: FlatTreeNode[] = [];
    const needle = debouncedSearch;

    for (const conn of sortedConnections) {
      const session = sessionByConnId.get(conn.id);
      const isExpanded = Boolean(expandedConnIds[conn.id]);
      const connNodeId = `conn:${conn.id}`;

      const meta = session ? schemaBySession[session.sessionId] : undefined;
      const shownSchemas = filterVisibleSchemas(meta?.schemas ?? [], conn.visibleSchemas);
      const totalSchemas = meta?.schemas.length ?? 0;
      // MongoDB always has a database level, so it never shows the "default" node: the
      // connection row spins until its databases arrive.
      const isMongo = conn.engine === "mongoDb";
      const isConnecting =
        Boolean(connectingIds[conn.id]) ||
        (isMongo && Boolean(meta?.loading) && totalSchemas === 0);
      const connMatches = fuzzyMatchLower(conn.name.toLowerCase(), needle);

      const childNodes: FlatTreeNode[] = [];
      if (session && isExpanded && meta) {
        const schemaNames =
          totalSchemas > 0 || isMongo ? shownSchemas.map((s) => s.name) : ["default"];

        for (const schemaName of schemaNames) {
          const schemaKey = `${session.sessionId}:${schemaName}`;
          const schemaNodeId = `schema:${schemaKey}`;
          // Only default to expanded when the tables are already loaded; otherwise the
          // first click would flip a "phantom-open" empty node closed (needing 2 clicks).
          const loadedTables = meta.tablesBySchema[schemaName];
          const tablesLoaded = loadedTables !== undefined;
          const schemaOpen = expandedSchemas[schemaKey] ?? tablesLoaded;
          const allTables = loadedTables ?? [];
          const allNamesLower = lowerTableNames(allTables);
          const filteredIdx: number[] = [];
          for (let i = 0; i < allTables.length; i += 1) {
            if (!needle || fuzzyMatchLower(allNamesLower[i], needle)) filteredIdx.push(i);
          }

          if (needle && filteredIdx.length === 0 && !fuzzyMatchLower(schemaName.toLowerCase(), needle)) {
            continue;
          }

          childNodes.push({
            id: schemaNodeId,
            parentId: connNodeId,
            kind: "schema",
            depth: 1,
            label: schemaName,
            nameLower: schemaName.toLowerCase(),
            conn,
            session,
            schemaName,
            expanded: schemaOpen,
            tablesLoaded,
            tableCount: filteredIdx.length,
          });

          if (schemaOpen || needle) {
            for (const i of filteredIdx) {
              const t = allTables[i];
              childNodes.push({
                id: `table:${session.sessionId}:${t.schema ?? ""}:${t.name}`,
                parentId: schemaNodeId,
                kind: "table",
                depth: 2,
                label: t.name,
                nameLower: allNamesLower[i],
                conn,
                session,
                schemaName,
                table: t,
              });
            }
          }
        }
      }

      if (needle && !connMatches && childNodes.length === 0) {
        continue;
      }

      out.push({
        id: connNodeId,
        parentId: null,
        kind: "connection",
        depth: 0,
        label: conn.name,
        nameLower: conn.name.toLowerCase(),
        conn,
        session,
        isConnecting,
        expanded: isExpanded,
        schemaCounts:
          totalSchemas > 1 || shownSchemas.length < totalSchemas
            ? { shown: shownSchemas.length, total: totalSchemas }
            : null,
      });
      for (const child of childNodes) out.push(child);
    }

    return out;
  }, [
    sortedConnections,
    sessionByConnId,
    connectingIds,
    expandedConnIds,
    expandedSchemas,
    schemaBySession,
    debouncedSearch,
  ]);

  const itemHeight = density === "comfortable" ? 32 : 26;
  const virtualizer = useVirtualizer({
    count: flatNodes.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => itemHeight,
    overscan: 15,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [itemHeight, virtualizer]);

  /** Focus the existing Redis tab for this session, or open a new one. */
  const openRedisTab = useCallback(
    (conn: ConnectionConfig, sessionId: string) => {
      const ws = useWorkspaceStore.getState();
      const existingTab = ws.tabs.find((t) => t.kind === "redis" && t.sessionId === sessionId);
      if (existingTab) {
        ws.setActiveTab(existingTab.id);
        return;
      }
      openTab({
        kind: "redis",
        title: `${conn.name} (Redis)`,
        sessionId,
        connectionId: conn.id,
      });
    },
    [openTab],
  );

  /** Open a leaf: the documents of a MongoDB collection, the rows of any other table. */
  const openTableNode = useCallback(
    (conn: ConnectionConfig, session: ActiveSessionInfo, t: TableSummary, preview: boolean) => {
      const target = { sessionId: session.sessionId, connectionId: conn.id, preview };
      if (conn.engine === "mongoDb") {
        openCollectionTab({ ...target, database: t.schema ?? "", collection: t.name });
      } else {
        openTableTab({ ...target, schema: t.schema ?? null, table: t.name });
      }
    },
    [openCollectionTab, openTableTab],
  );

  /** Expand or collapse a connected node, loading its tree if nothing has yet. */
  const setConnExpanded = useCallback(
    (conn: ConnectionConfig, session: ActiveSessionInfo, expanded: boolean) => {
      setExpandedConnIds((p) => ({ ...p, [conn.id]: expanded }));
      // Sessions opened from the command palette or quick connect may have no metadata.
      const loaded = useSchemaStore.getState().bySession[session.sessionId];
      if (expanded && !loaded && conn.engine !== "redis") {
        void loadSessionMetadata(session.sessionId);
      }
    },
    [loadSessionMetadata],
  );

  const handleConnect = useCallback(
    async (conn: ConnectionConfig) => {
      const existing = sessionByConnId.get(conn.id);
      if (existing) {
        selectSession(existing.sessionId);
        // Redis has no table tree: its workspace is the tab itself, so a click on an
        // already-connected node must (re)open or focus that tab.
        if (conn.engine === "redis") {
          openRedisTab(conn, existing.sessionId);
        } else {
          setConnExpanded(conn, existing, !expandedConnIds[conn.id]);
        }
        return;
      }
      try {
        const session = await connect(conn.id);
        setExpandedConnIds((p) => ({ ...p, [conn.id]: true }));
        if (conn.engine === "redis") {
          openRedisTab(conn, session.sessionId);
        } else {
          await loadSessionMetadata(session.sessionId);
          await restoreDrafts(session.sessionId, conn.id);
        }
        setStatusMessage(`Connected to ${conn.name}`);
      } catch (err) {
        pushToast({
          kind: "error",
          title: `Connection failed: ${conn.name}`,
          detail: errorText(err),
        });
      }
    },
    [
      sessionByConnId,
      selectSession,
      connect,
      openRedisTab,
      expandedConnIds,
      setConnExpanded,
      loadSessionMetadata,
      restoreDrafts,
      setStatusMessage,
      pushToast,
    ],
  );

  // Oracle: never drop uncommitted work silently on disconnect.
  const handleDisconnect = async (conn: ConnectionConfig, session: ActiveSessionInfo) => {
    const tx = await useTransactionStore.getState().refresh(session.sessionId);
    const finish = async () => {
      await disconnect(session.sessionId);
      useTransactionStore.getState().clear(session.sessionId);
      clearSchemaSession(session.sessionId);
    };
    if (!tx?.pending) {
      await finish();
      return;
    }
    requestDangerConfirm({
      title: `Discard uncommitted changes on "${conn.name}"?`,
      description: `${tx.pendingStatements} statement(s) have not been committed. Disconnecting will ROLLBACK them. To keep them, cancel and press Commit first.`,
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: conn.database,
      environment: conn.environment,
      confirmLabel: "Rollback & Disconnect",
      warnings: [
        {
          kind: "UNCOMMITTED_TRANSACTION",
          line: 0,
          reason: "Pending transaction will be rolled back.",
          statementPreview: "ROLLBACK",
        },
      ],
      onConfirm: () => void finish(),
    });
  };

  const handleToggleSchema = useCallback(
    (session: ActiveSessionInfo, schemaName: string, currentlyOpen: boolean) => {
      const schemaKey = `${session.sessionId}:${schemaName}`;
      setExpandedSchemas((p) => ({ ...p, [schemaKey]: !currentlyOpen }));
      const meta = schemaBySession[session.sessionId];
      if (!meta?.tablesBySchema[schemaName]) {
        void loadTablesForSchema(
          session.sessionId,
          null,
          schemaName === "default" ? null : schemaName,
        ).catch((err) => {
          // Close the node again instead of spinning forever; the next click retries.
          setExpandedSchemas((p) => ({ ...p, [schemaKey]: false }));
          pushToast({
            kind: "error",
            title: `Failed to open ${schemaName}`,
            detail: errorText(err),
          });
        });
      }
    },
    [schemaBySession, loadTablesForSchema, pushToast],
  );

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
      pushToast({ kind: "error", title: `Failed to load DDL for ${table.name}`, detail: errorText(err) });
    }
  };

  // U-03 + U-20: Destructive DDL from Object Tree ALWAYS prompts DangerConfirmDialog
  const confirmTruncateTable = (conn: ConnectionConfig, session: ActiveSessionInfo, t: TableSummary) => {
    const fullName = t.schema ? `${t.schema}.${t.name}` : t.name;
    requestDangerConfirm({
      title: `Truncate table "${fullName}"?`,
      description: "This will permanently delete all rows in the table.",
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: conn.database,
      environment: conn.environment,
      readOnly: conn.readOnly,
      requireTypeObject: conn.environment === "prod" ? t.name : null,
      confirmLabel: "Truncate Table",
      warnings: [
        {
          kind: "TRUNCATE",
          line: 0,
          reason: "TRUNCATE removes all rows from the table.",
          statementPreview: `TRUNCATE TABLE ${fullName};`,
          targetObject: t.name,
        },
      ],
      onConfirm: () => {
        void api
          .truncateTable(session.sessionId, t.schema ?? null, t.name)
          .then(() => {
            setStatusMessage(`Truncated ${fullName}`);
            pushToast({ kind: "success", title: `Truncated ${fullName}` });
          })
          .catch((err) => {
            pushToast({ kind: "error", title: `Truncate failed: ${fullName}`, detail: errorText(err) });
          });
      },
    });
  };

  const confirmDropTable = (conn: ConnectionConfig, session: ActiveSessionInfo, t: TableSummary) => {
    const fullName = t.schema ? `${t.schema}.${t.name}` : t.name;
    requestDangerConfirm({
      title: `Drop table "${fullName}"?`,
      description: "This will permanently remove the table structure and all of its data.",
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: conn.database,
      environment: conn.environment,
      readOnly: conn.readOnly,
      requireTypeObject: conn.environment === "prod" ? t.name : null,
      confirmLabel: "Drop Table",
      warnings: [
        {
          kind: "DROP",
          line: 0,
          reason: "DROP permanently removes database objects and their data.",
          statementPreview: `DROP TABLE ${fullName};`,
          targetObject: t.name,
        },
      ],
      onConfirm: () => {
        void api
          .dropTable(session.sessionId, t.schema ?? null, t.name)
          .then(async () => {
            await loadSessionMetadata(session.sessionId, true);
            setStatusMessage(`Dropped ${fullName}`);
            pushToast({ kind: "success", title: `Dropped ${fullName}` });
          })
          .catch((err) => {
            pushToast({ kind: "error", title: `Drop failed: ${fullName}`, detail: errorText(err) });
          });
      },
    });
  };

  // U-26: Full keyboard navigation + type-ahead jump in Object Tree
  const handleTreeKeyDown = (e: React.KeyboardEvent) => {
    if (flatNodes.length === 0) return;
    const currentIdx = flatNodes.findIndex((n) => n.id === focusedId);
    const activeIdx = currentIdx >= 0 ? currentIdx : 0;
    const current = flatNodes[activeIdx];

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const nextIdx = Math.min(flatNodes.length - 1, activeIdx + 1);
      setFocusedId(flatNodes[nextIdx].id);
      virtualizer.scrollToIndex(nextIdx, { align: "auto" });
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      const nextIdx = Math.max(0, activeIdx - 1);
      setFocusedId(flatNodes[nextIdx].id);
      virtualizer.scrollToIndex(nextIdx, { align: "auto" });
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (current.kind === "connection") {
        if (!current.session) {
          void handleConnect(current.conn);
        } else if (!current.expanded) {
          setConnExpanded(current.conn, current.session, true);
        } else if (activeIdx + 1 < flatNodes.length && flatNodes[activeIdx + 1].parentId === current.id) {
          setFocusedId(flatNodes[activeIdx + 1].id);
          virtualizer.scrollToIndex(activeIdx + 1, { align: "auto" });
        }
      } else if (current.kind === "schema") {
        if (!current.expanded) {
          handleToggleSchema(current.session, current.schemaName, false);
        } else if (activeIdx + 1 < flatNodes.length && flatNodes[activeIdx + 1].parentId === current.id) {
          setFocusedId(flatNodes[activeIdx + 1].id);
          virtualizer.scrollToIndex(activeIdx + 1, { align: "auto" });
        }
      }
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (current.kind === "connection" && current.expanded) {
        setExpandedConnIds((p) => ({ ...p, [current.conn.id]: false }));
      } else if (current.kind === "schema" && current.expanded) {
        handleToggleSchema(current.session, current.schemaName, true);
      } else if (current.parentId) {
        const parentIdx = flatNodes.findIndex((n) => n.id === current.parentId);
        if (parentIdx >= 0) {
          setFocusedId(flatNodes[parentIdx].id);
          virtualizer.scrollToIndex(parentIdx, { align: "auto" });
        }
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (current.kind === "connection") {
        void handleConnect(current.conn);
      } else if (current.kind === "schema") {
        handleToggleSchema(current.session, current.schemaName, current.expanded);
      } else if (current.kind === "table") {
        if (isModKey(e) && current.conn.engine !== "mongoDb") {
          openStructureTab({
            sessionId: current.session.sessionId,
            connectionId: current.conn.id,
            schema: current.table.schema ?? null,
            table: current.table.name,
          });
        } else {
          openTableNode(current.conn, current.session, current.table, false);
        }
      }
      return;
    }

    // Type-ahead jump when typing printable characters (no modifiers)
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const ta = typeAheadRef.current;
      ta.buffer = (ta.buffer + e.key).toLowerCase();
      if (ta.timer) clearTimeout(ta.timer);
      ta.timer = setTimeout(() => {
        ta.buffer = "";
      }, 650);

      const start = (activeIdx + 1) % flatNodes.length;
      for (let step = 0; step < flatNodes.length; step += 1) {
        const idx = (start + step) % flatNodes.length;
        if (flatNodes[idx].nameLower.startsWith(ta.buffer)) {
          setFocusedId(flatNodes[idx].id);
          virtualizer.scrollToIndex(idx, { align: "auto" });
          break;
        }
      }
    }
  };

  // Single list-level context menu: remember the right-clicked node; rows without a menu
  // (schema nodes, empty space) suppress it.
  const handleListContextMenu = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-node-index]");
    const node = el ? flatNodes[Number(el.dataset.nodeIndex)] : undefined;
    if (!node || node.kind === "schema") {
      e.preventDefault();
      return;
    }
    setContextNode(node);
  };

  const renderContextMenuItems = (node: FlatTreeNode) => {
    if (node.kind === "connection") {
      const { conn, session, schemaCounts } = node;
      return (
        <>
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
                {conn.engine === "mongoDb" ? "New Command (JSON)" : "New SQL Query"}
              </ContextMenu.Item>
              <ContextMenu.Item
                onSelect={() => void loadSessionMetadata(session.sessionId, true)}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh Metadata
              </ContextMenu.Item>
              {schemaCounts && (
                <ContextMenu.Item
                  onSelect={() => setSchemaPicker({ conn, session })}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Layers className="h-3.5 w-3.5" />
                  Choose {schemaNoun(conn, true)}...
                </ContextMenu.Item>
              )}
              {conn.engine !== "mongoDb" && conn.engine !== "redis" && (
                <ContextMenu.Item
                  onSelect={() =>
                    openDiagramTab({
                      sessionId: session.sessionId,
                      connectionId: conn.id,
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Network className="h-3.5 w-3.5 text-primary" />
                  New ER Diagram
                </ContextMenu.Item>
              )}
              {conn.engine !== "mongoDb" && (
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
              )}
              <ContextMenu.Item
                onSelect={() => void handleDisconnect(conn, session)}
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
        </>
      );
    }
    if (node.kind === "table") {
      const { conn, session, table: t } = node;
      if (conn.engine === "mongoDb") {
        return (
          <>
            <ContextMenu.Item
              onSelect={() => openTableNode(conn, session, t, false)}
              className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              Open Documents
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={() => void navigator.clipboard.writeText(t.name)}
              className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              Copy Name
            </ContextMenu.Item>
          </>
        );
      }
      const wsState = useWorkspaceStore.getState();
      const activeDiagramTab =
        wsState.tabs.find(
          (tb) =>
            tb.id === wsState.activeTabId &&
            tb.kind === "diagram" &&
            tb.sessionId === session.sessionId,
        ) ??
        wsState.tabs.find(
          (tb) => tb.kind === "diagram" && tb.sessionId === session.sessionId,
        );

      return (
        <>
          <ContextMenu.Item
            onSelect={() => openTableNode(conn, session, t, false)}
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
              openDiagramTab({
                sessionId: session.sessionId,
                connectionId: conn.id,
                schema: t.schema ?? null,
                table: t.name,
              })
            }
            className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Network className="h-3.5 w-3.5 text-primary" />
            Show Diagram
          </ContextMenu.Item>
          {activeDiagramTab && (
            <ContextMenu.Item
              onSelect={() => {
                useWorkspaceStore.getState().setActiveTab(activeDiagramTab.id);
                void useDiagramStore
                  .getState()
                  .addTables(activeDiagramTab.id, session.sessionId, [
                    { schema: t.schema ?? null, name: t.name },
                  ]);
              }}
              className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Plus className="h-3.5 w-3.5 text-primary" />
              Add to Active Diagram
            </ContextMenu.Item>
          )}
          <ContextMenu.Item
            onSelect={() => void handleShowDdl(session.sessionId, conn.id, t)}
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
                onSelect={() => confirmTruncateTable(conn, session, t)}
                className="cursor-pointer rounded px-2 py-1.5 text-warning hover:bg-warning/10"
              >
                Truncate Table...
              </ContextMenu.Item>
              <ContextMenu.Item
                onSelect={() => confirmDropTable(conn, session, t)}
                className="cursor-pointer rounded px-2 py-1.5 text-danger hover:bg-danger/10"
              >
                Drop Table...
              </ContextMenu.Item>
            </>
          )}
        </>
      );
    }
    return null;
  };

  return (
    <div className="flex h-full flex-col bg-surface select-none">
      {/* Sidebar Header */}
      <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-muted">
          Explorer
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="primary"
            size="xs"
            onClick={() => openConnectionModal(null)}
            title="New Connection"
            aria-label="New Connection"
          >
            <Plus className="h-3.5 w-3.5" />
            New
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={toggleSidebar}
            title="Collapse Sidebar"
            aria-label="Collapse Sidebar"
          >
            <PanelLeftClose className="h-3.5 w-3.5 text-muted" />
          </Button>
        </div>
      </div>

      {/* Debounced Fuzzy Search */}
      <div className="border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter tables & connections..."
            aria-label="Filter tables and connections"
            className="pl-7"
          />
        </div>
      </div>

      {/* Virtualized Tree */}
      <div
        ref={listRef}
        role="tree"
        aria-label="Database objects"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
        className="flex-1 overflow-y-auto p-1.5 text-xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50"
      >
        {sortedConnections.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-muted">
            <Database className="h-8 w-8 opacity-40" />
            <p className="text-xs">No saved connections yet.</p>
            <Button variant="outline" size="xs" onClick={() => openConnectionModal(null)}>
              Add Connection
            </Button>
          </div>
        ) : flatNodes.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted">No matching objects.</div>
        ) : (
          <ContextMenu.Root>
            <ContextMenu.Trigger asChild>
              <div
                onContextMenu={handleListContextMenu}
                style={{
                  height: virtualizer.getTotalSize(),
                  width: "100%",
                  position: "relative",
                }}
              >
                {virtualizer.getVirtualItems().map((vItem) => {
                  const node = flatNodes[vItem.index];
                  const isFocused = node.id === focusedId;

                  if (node.kind === "connection") {
                    const { conn, session, isConnecting, expanded, schemaCounts } = node;
                    return (
                      <div
                        key={node.id}
                        data-node-index={vItem.index}
                        role="treeitem"
                        aria-level={1}
                        aria-expanded={session ? expanded : undefined}
                        aria-selected={isFocused}
                        className="flex items-center gap-0.5"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setFocusedId(node.id);
                            void handleConnect(conn);
                          }}
                          className={cn(
                            "flex h-full min-w-0 flex-1 items-center justify-between gap-1 rounded px-1.5 text-left hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-primary/50",
                            session && "font-medium text-foreground",
                            isFocused && "bg-primary/15 text-foreground",
                          )}
                          style={
                            conn.color
                              ? { borderLeft: `3px solid ${conn.color}` }
                              : undefined
                          }
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {isConnecting ? (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                            ) : session ? (
                              expanded ? (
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
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {conn.readOnly && <Badge variant="readonly">RO</Badge>}
                            <Badge variant={envBadgeVariant(conn.environment)}>
                              {conn.environment}
                            </Badge>
                          </span>
                        </button>
                        {session && schemaCounts && (
                          <button
                            type="button"
                            onClick={() => setSchemaPicker({ conn, session })}
                            onKeyDown={(e) => {
                              // Activates this button, not the focused tree node.
                              if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                            }}
                            title={`Showing ${schemaCounts.shown} of ${schemaCounts.total} ${schemaNoun(conn, true).toLowerCase()}. Click to choose.`}
                            aria-label={`Choose ${schemaNoun(conn, true).toLowerCase()} of ${conn.name}`}
                            className="flex h-full shrink-0 items-center gap-0.5 rounded px-1 text-[10px] text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
                          >
                            <Layers className="h-3 w-3" />
                            {schemaCounts.shown}/{schemaCounts.total}
                          </button>
                        )}
                      </div>
                    );
                  }

                  if (node.kind === "schema") {
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={2}
                        aria-expanded={node.expanded}
                        aria-selected={isFocused}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: 16,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setFocusedId(node.id);
                            handleToggleSchema(node.session, node.schemaName, node.expanded);
                          }}
                          className={cn(
                            "flex h-full w-full items-center gap-1 rounded px-1.5 text-[11px] font-medium text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50",
                            isFocused && "bg-primary/15 text-foreground",
                          )}
                        >
                          {node.expanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0" />
                          )}
                          {node.conn.engine === "mongoDb" ? (
                            <Database className="h-3 w-3 shrink-0 text-emerald-500" />
                          ) : (
                            <Layers className="h-3 w-3 shrink-0 text-primary/80" />
                          )}
                          <span className="truncate">{node.label}</span>
                          {node.tablesLoaded ? (
                            <span className="ml-auto text-[10px] opacity-75">{node.tableCount}</span>
                          ) : node.expanded ? (
                            <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin" />
                          ) : null}
                        </button>
                      </div>
                    );
                  }

                  // Table / View leaf node
                  const { conn, session, table: t } = node;
                  return (
                    <div
                      key={node.id}
                      data-node-index={vItem.index}
                      role="treeitem"
                      aria-level={3}
                      aria-selected={isFocused}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: vItem.size,
                        transform: `translateY(${vItem.start}px)`,
                        paddingLeft: 32,
                      }}
                    >
                      <button
                        type="button"
                        draggable={conn.engine !== "mongoDb"}
                        onDragStart={(e) => {
                          if (conn.engine === "mongoDb") return;
                          e.dataTransfer.effectAllowed = "copy";
                          e.dataTransfer.setData(
                            DIAGRAM_TABLE_MIME,
                            serializeDraggedTable({
                              sessionId: session.sessionId,
                              schema: t.schema ?? null,
                              name: t.name,
                            }),
                          );
                        }}
                        onClick={() => {
                          setFocusedId(node.id);
                          // U-41: Single-click opens as preview tab (VS Code style)
                          openTableNode(conn, session, t, true);
                        }}
                        onDoubleClick={() => {
                          setFocusedId(node.id);
                          // U-41: Double-click pins the tab
                          openTableNode(conn, session, t, false);
                        }}
                        title={t.comment ? `${t.name} — ${t.comment}` : t.name}
                        className={cn(
                          "flex h-full w-full items-center gap-1.5 rounded px-1.5 text-left text-foreground/90 hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-primary/50",
                          isFocused && "bg-primary/15 text-foreground font-medium",
                        )}
                      >
                        {t.kind === "collection" ? (
                          <Folder className="h-3 w-3 shrink-0 text-amber-500" />
                        ) : t.kind === "view" || t.kind === "materializedView" ? (
                          <Eye className="h-3 w-3 shrink-0 text-sky-500" />
                        ) : (
                          <Table2 className="h-3 w-3 shrink-0 text-muted" />
                        )}
                        <span className="truncate">{t.name}</span>
                        {t.kind === "collection" && t.rowCountEstimate != null && (
                          <span className="ml-auto shrink-0 text-[10px] text-muted">
                            {t.rowCountEstimate.toLocaleString()}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </ContextMenu.Trigger>

            <ContextMenu.Portal>
              <ContextMenu.Content className="z-50 min-w-44 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                {contextNode && renderContextMenuItems(contextNode)}
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        )}
      </div>

      <SchemaPickerModal target={schemaPicker} onClose={() => setSchemaPicker(null)} />
    </div>
  );
});
