import * as ContextMenu from "@radix-ui/react-context-menu";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Activity,
  Braces,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  DatabaseBackup,
  Download,
  Edit3,
  Eye,
  FileCode2,
  FileSpreadsheet,
  Folder,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  FunctionSquare,
  GitCompare,
  GitCompareArrows,
  Hash,
  KeyRound,
  Layers,
  Link2,
  ListTree,
  Loader2,
  Network,
  Package,
  PanelLeftClose,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Wand2,
  Workflow,
  Wrench,
  Zap,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type ActiveSessionInfo,
  type ColumnDef,
  type ConnectionConfig,
  type ConnectionFolder,
  type RoutineDef,
  type SequenceDef,
  type TableSummary,
  type TriggerDef,
  type TypeDef,
} from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { errorText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isModKey } from "../../lib/shortcuts";
import {
  buildConnectionUri,
  buildSqlTemplate,
  buildSwitchContextSql,
  quoteIdent,
} from "../../lib/sqlHelpers";
import { useAuditStore } from "../../stores/useAuditStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useDiagramStore } from "../../stores/useDiagramStore";
import { filterVisibleSchemas, useSchemaStore } from "../../stores/useSchemaStore";
import { useTransactionStore } from "../../stores/useTransactionStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { DIAGRAM_TABLE_MIME, serializeDraggedTable } from "../Diagram/dragData";
import {
  DatabasePickerModal,
  type DatabasePickerTarget,
} from "../Modals/DatabasePickerModal";
import { InputPromptModal, type InputPromptConfig } from "../Modals/InputPromptModal";
import {
  schemaNoun,
  SchemaPickerModal,
  type SchemaPickerTarget,
} from "../Modals/SchemaPickerModal";
import { Badge, Button, Input } from "../ui/primitives";

type SchemaGroupKind =
  | "tables"
  | "views"
  | "materializedViews"
  | "sequences"
  | "types"
  | "triggers"
  | "functions"
  | "procedures"
  | "packages";

type FlatTreeNode =
  | {
      id: string;
      parentId: string | null;
      kind: "folder";
      depth: 0;
      label: string;
      nameLower: string;
      folder: ConnectionFolder;
      expanded: boolean;
      connectionCount: number;
    }
  | {
      id: string;
      parentId: string | null;
      kind: "connection";
      depth: 0 | 1;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session?: ActiveSessionInfo;
      isConnecting: boolean;
      expanded: boolean;
      databasePickerInfo: { activeDb: string; count: number } | null;
      schemaCounts: { shown: number; total: number } | null;
    }
  | {
      id: string;
      parentId: string;
      kind: "schema";
      depth: number;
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
      depth: number;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      table: TableSummary;
      expanded: boolean;
      structureLoading: boolean;
    }
  | {
      id: string;
      parentId: string;
      kind: "column";
      depth: number;
      label: string;
      nameLower: string;
      column: ColumnDef;
      isFk: boolean;
      fkTarget?: string;
    }
  | {
      id: string;
      parentId: string;
      kind: "tableSubInfo";
      depth: number;
      label: string;
      nameLower: string;
      subKind: "index" | "fk" | "trigger";
      detail: string;
    }
  | {
      id: string;
      parentId: string;
      kind: "schemaGroup";
      depth: number;
      label: string;
      nameLower: string;
      groupKind: SchemaGroupKind;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      expanded: boolean;
      loaded: boolean;
      count: number;
    }
  | {
      id: string;
      parentId: string;
      kind: "sequence";
      depth: number;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      sequence: SequenceDef;
    }
  | {
      id: string;
      parentId: string;
      kind: "customType";
      depth: number;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      customType: TypeDef;
    }
  | {
      id: string;
      parentId: string;
      kind: "trigger";
      depth: number;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      trigger: TriggerDef;
    }
  | {
      id: string;
      parentId: string;
      kind: "routine";
      depth: number;
      label: string;
      nameLower: string;
      conn: ConnectionConfig;
      session: ActiveSessionInfo;
      schemaName: string;
      routine: RoutineDef;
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
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [expandedConnIds, setExpandedConnIds] = useState<Record<string, boolean>>({});
  const [expandedSchemas, setExpandedSchemas] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [loadingTableIds, setLoadingTableIds] = useState<Record<string, boolean>>({});
  const [expandedSchemaGroups, setExpandedSchemaGroups] = useState<Record<string, boolean>>({});
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const typeAheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: "",
    timer: null,
  });
  useEffect(
    () => () => {
      if (typeAheadRef.current.timer) {
        clearTimeout(typeAheadRef.current.timer);
        typeAheadRef.current.timer = null;
      }
    },
    [],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const [contextNode, setContextNode] = useState<FlatTreeNode | null>(null);
  const [databasePicker, setDatabasePicker] = useState<DatabasePickerTarget | null>(null);
  const [schemaPicker, setSchemaPicker] = useState<SchemaPickerTarget | null>(null);
  const [inputPrompt, setInputPrompt] = useState<InputPromptConfig | null>(null);

  const connections = useConnectionStore((s) => s.connections);
  const folders = useConnectionStore((s) => s.folders);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const connectingIds = useConnectionStore((s) => s.connectingIds);
  const connect = useConnectionStore((s) => s.connect);
  const disconnect = useConnectionStore((s) => s.disconnect);
  const reconnectSession = useConnectionStore((s) => s.reconnectSession);
  const saveConnection = useConnectionStore((s) => s.saveConnection);
  const deleteConnection = useConnectionStore((s) => s.deleteConnection);
  const duplicateConnection = useConnectionStore((s) => s.duplicateConnection);
  const saveFolder = useConnectionStore((s) => s.saveFolder);
  const deleteFolder = useConnectionStore((s) => s.deleteFolder);
  const selectSession = useConnectionStore((s) => s.selectSession);

  const schemaBySession = useSchemaStore((s) => s.bySession);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const loadTablesForSchema = useSchemaStore((s) => s.loadTablesForSchema);
  const loadTriggersForSchema = useSchemaStore((s) => s.loadTriggersForSchema);
  const loadRoutinesForSchema = useSchemaStore((s) => s.loadRoutinesForSchema);
  const loadSequencesForSchema = useSchemaStore((s) => s.loadSequencesForSchema);
  const loadTypesForSchema = useSchemaStore((s) => s.loadTypesForSchema);
  const loadTableStructureCached = useSchemaStore((s) => s.loadTableStructureCached);
  const clearSchemaSession = useSchemaStore((s) => s.clearSession);

  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openCollectionTab = useWorkspaceStore((s) => s.openCollectionTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const openDiagramTab = useWorkspaceStore((s) => s.openDiagramTab);
  const openMonitorTab = useWorkspaceStore((s) => s.openMonitorTab);
  const openQueryBuilderTab = useWorkspaceStore((s) => s.openQueryBuilderTab);
  const renameTableTabs = useWorkspaceStore((s) => s.renameTableTabs);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);

  const t = useT();
  const density = useUiStore((s) => s.density);
  const tableClickAction = useUiStore((s) => s.tableClickAction);
  const profiles = useUiStore((s) => s.profiles);
  const activeProfile = useUiStore((s) => s.activeProfile);
  const profileByConnectionId = useUiStore((s) => s.profileByConnectionId);
  const assignConnectionProfile = useUiStore((s) => s.assignConnectionProfile);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const openCreateTableModal = useUiStore((s) => s.openCreateTableModal);
  const openSchemaDumpModal = useUiStore((s) => s.openSchemaDumpModal);
  const setSchemaCompareOpen = useUiStore((s) => s.setSchemaCompareOpen);
  const setDataCompareOpen = useUiStore((s) => s.setDataCompareOpen);
  const setGlobalSearchOpen = useUiStore((s) => s.setGlobalSearchOpen);
  const openMockDataModal = useUiStore((s) => s.openMockDataModal);
  const openObjectDesignerModal = useUiStore((s) => s.openObjectDesignerModal);
  const openBackupRestoreModal = useUiStore((s) => s.openBackupRestoreModal);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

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

  const sortedFolders = useMemo(
    () => [...folders].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    [folders],
  );

  const sortedConnections = useMemo(
    () =>
      [...connections]
        .filter((c) => {
          if (!activeProfile || activeProfile === "All") return true;
          const assigned = profileByConnectionId[c.id] ?? "Default";
          return assigned === activeProfile;
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    [connections, activeProfile, profileByConnectionId],
  );

  // Build flattened virtualized tree supporting folders -> connections -> databases/schemas -> tables -> inline columns/indexes/fks + triggers/routines
  const flatNodes = useMemo<FlatTreeNode[]>(() => {
    const out: FlatTreeNode[] = [];
    const needle = debouncedSearch;

    const pushConnectionSubtree = (
      conn: ConnectionConfig,
      parentId: string | null,
      baseDepth: 0 | 1,
    ) => {
      const session = sessionByConnId.get(conn.id);
      const isExpanded = Boolean(expandedConnIds[conn.id]);
      const connNodeId = `conn:${conn.id}`;

      const meta = session ? schemaBySession[session.sessionId] : undefined;
      const shownSchemas = filterVisibleSchemas(meta?.schemas ?? [], conn.visibleSchemas);
      const totalSchemas = meta?.schemas.length ?? 0;
      const isMongo = conn.engine === "mongoDb";
      const isConnecting =
        Boolean(connectingIds[conn.id]) ||
        (isMongo && Boolean(meta?.loading) && totalSchemas === 0);
      const connMatches = fuzzyMatchLower(conn.name.toLowerCase(), needle);

      const childNodes: FlatTreeNode[] = [];
      const supportsDatabasePicker =
        Boolean(session && meta) &&
        (conn.engine === "postgres" || conn.engine === "mssql" || conn.engine === "mySql") &&
        (meta?.databases.length ?? 0) > 0;
      const activeDbName =
        meta?.databases.find((d) => d.isDefault)?.name ??
        session?.database ??
        conn.database ??
        "";

      if (session && isExpanded && meta) {
        const schemaNames =
          totalSchemas > 0 || isMongo ? shownSchemas.map((s) => s.name) : ["default"];

        for (const schemaName of schemaNames) {
          const schemaKey = `${session.sessionId}:${schemaName}`;
          const schemaNodeId = `schema:${schemaKey}`;
          const loadedTables = meta.tablesBySchema[schemaName];
          const tablesLoaded = loadedTables !== undefined;
          const schemaOpen = expandedSchemas[schemaKey] ?? tablesLoaded;
          const allTables = loadedTables ?? [];
          const allNamesLower = lowerTableNames(allTables);
          const filteredIdx: number[] = [];
          for (let i = 0; i < allTables.length; i += 1) {
            if (!needle || fuzzyMatchLower(allNamesLower[i], needle)) filteredIdx.push(i);
          }

          if (
            needle &&
            filteredIdx.length === 0 &&
            !fuzzyMatchLower(schemaName.toLowerCase(), needle)
          ) {
            continue;
          }

          childNodes.push({
            id: schemaNodeId,
            parentId: connNodeId,
            kind: "schema",
            depth: baseDepth + 1,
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
            const renderTableSubtree = (t: TableSummary, nameLower: string, parentNodeId: string, tableDepth: number) => {
              const tableNodeId = `table:${session.sessionId}:${t.schema ?? ""}:${t.name}`;
              const tableExpanded = Boolean(expandedTables[tableNodeId]);
              childNodes.push({
                id: tableNodeId,
                parentId: parentNodeId,
                kind: "table",
                depth: tableDepth,
                label: t.name,
                nameLower,
                conn,
                session,
                schemaName,
                table: t,
                expanded: tableExpanded,
                structureLoading: Boolean(loadingTableIds[tableNodeId]),
              });

              if (tableExpanded && conn.engine !== "mongoDb") {
                const stKey = `${t.schema ?? ""}.${t.name}`;
                const st = meta.structuresByTable?.[stKey];
                if (st) {
                  const fkColTarget = new Map<string, string>();
                  for (const fk of st.foreignKeys) {
                    fk.columns.forEach((c, idx) => {
                      const refCol = fk.refColumns[idx] ?? fk.refColumns[0] ?? "";
                      fkColTarget.set(c, `${fk.refTable}${refCol ? `.${refCol}` : ""}`);
                    });
                  }
                  for (const col of st.columns) {
                    const fkTarget = fkColTarget.get(col.name);
                    childNodes.push({
                      id: `col:${tableNodeId}:${col.name}`,
                      parentId: tableNodeId,
                      kind: "column",
                      depth: tableDepth + 1,
                      label: col.name,
                      nameLower: col.name.toLowerCase(),
                      column: col,
                      isFk: Boolean(fkTarget),
                      fkTarget,
                    });
                  }
                  for (const idx of st.indexes) {
                    if (idx.isPrimary) continue;
                    childNodes.push({
                      id: `idx:${tableNodeId}:${idx.name}`,
                      parentId: tableNodeId,
                      kind: "tableSubInfo",
                      depth: tableDepth + 1,
                      label: idx.name,
                      nameLower: idx.name.toLowerCase(),
                      subKind: "index",
                      detail: `${idx.isUnique ? "UNIQUE · " : ""}${idx.columns.join(", ")}`,
                    });
                  }
                  for (const fk of st.foreignKeys) {
                    childNodes.push({
                      id: `fk:${tableNodeId}:${fk.name}`,
                      parentId: tableNodeId,
                      kind: "tableSubInfo",
                      depth: tableDepth + 1,
                      label: fk.name,
                      nameLower: fk.name.toLowerCase(),
                      subKind: "fk",
                      detail: `→ ${fk.refTable}(${fk.refColumns.join(", ")})`,
                    });
                  }
                  for (const tr of st.triggers) {
                    childNodes.push({
                      id: `tr:${tableNodeId}:${tr.name}`,
                      parentId: tableNodeId,
                      kind: "tableSubInfo",
                      depth: tableDepth + 1,
                      label: tr.name,
                      nameLower: tr.name.toLowerCase(),
                      subKind: "trigger",
                      detail: `${tr.timing} ${tr.event}`,
                    });
                  }
                }
              }
            };

            if (isMongo) {
              for (const i of filteredIdx) {
                renderTableSubtree(allTables[i], allNamesLower[i], schemaNodeId, baseDepth + 2);
              }
            } else {
              // Group SQL objects into clean collapsible folders:
              // Tables, Views, Materialized Views, Sequences, Types, Triggers, Functions, Procedures, Packages
              const tableIndices: number[] = [];
              const viewIndices: number[] = [];
              const mviewIndices: number[] = [];
              for (const i of filteredIdx) {
                const k = allTables[i].kind;
                if (k === "materializedView") mviewIndices.push(i);
                else if (k === "view") viewIndices.push(i);
                else tableIndices.push(i);
              }

              const tablesGroupId = `group:tables:${schemaKey}`;
              const tablesOpen = Boolean(expandedSchemaGroups[tablesGroupId]) || Boolean(needle);
              childNodes.push({
                id: tablesGroupId,
                parentId: schemaNodeId,
                kind: "schemaGroup",
                depth: baseDepth + 2,
                label: "Tables",
                nameLower: "tables",
                groupKind: "tables",
                conn,
                session,
                schemaName,
                expanded: tablesOpen,
                loaded: tablesLoaded,
                count: tableIndices.length,
              });
              if (tablesOpen) {
                for (const i of tableIndices) {
                  renderTableSubtree(allTables[i], allNamesLower[i], tablesGroupId, baseDepth + 3);
                }
              }

              const viewsGroupId = `group:views:${schemaKey}`;
              const viewsOpen = Boolean(expandedSchemaGroups[viewsGroupId]) || (Boolean(needle) && viewIndices.length > 0);
              if (!needle || viewIndices.length > 0) {
                childNodes.push({
                  id: viewsGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: "Views",
                  nameLower: "views",
                  groupKind: "views",
                  conn,
                  session,
                  schemaName,
                  expanded: viewsOpen,
                  loaded: tablesLoaded,
                  count: viewIndices.length,
                });
                if (viewsOpen) {
                  for (const i of viewIndices) {
                    renderTableSubtree(allTables[i], allNamesLower[i], viewsGroupId, baseDepth + 3);
                  }
                }
              }

              const supportsMViews = conn.engine === "postgres" || conn.engine === "oracle";
              if ((supportsMViews && !needle) || mviewIndices.length > 0) {
                const mviewsGroupId = `group:mviews:${schemaKey}`;
                const mviewsOpen =
                  Boolean(expandedSchemaGroups[mviewsGroupId]) || (Boolean(needle) && mviewIndices.length > 0);
                childNodes.push({
                  id: mviewsGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: "Materialized Views",
                  nameLower: "materialized views mviews",
                  groupKind: "materializedViews",
                  conn,
                  session,
                  schemaName,
                  expanded: mviewsOpen,
                  loaded: tablesLoaded,
                  count: mviewIndices.length,
                });
                if (mviewsOpen) {
                  for (const i of mviewIndices) {
                    renderTableSubtree(allTables[i], allNamesLower[i], mviewsGroupId, baseDepth + 3);
                  }
                }
              }
            }

            // Sequences, Types, Triggers, Functions, Procedures, Packages under SQL schemas (lazy loaded on expand)
            if (!needle && !isMongo && conn.engine !== "redis") {
              const supportsSequencesAndTypes =
                conn.engine === "postgres" || conn.engine === "oracle" || conn.engine === "mssql";

              if (supportsSequencesAndTypes) {
                const seqGroupId = `group:sequences:${schemaKey}`;
                const seqLoaded = meta.sequencesBySchema?.[schemaName] !== undefined;
                const sequences = meta.sequencesBySchema?.[schemaName] ?? [];
                const seqOpen = Boolean(expandedSchemaGroups[seqGroupId]);
                childNodes.push({
                  id: seqGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: "Sequences",
                  nameLower: "sequences",
                  groupKind: "sequences",
                  conn,
                  session,
                  schemaName,
                  expanded: seqOpen,
                  loaded: seqLoaded,
                  count: sequences.length,
                });
                if (seqOpen && seqLoaded) {
                  for (const sequence of sequences) {
                    childNodes.push({
                      id: `sequence:${schemaKey}:${sequence.name}`,
                      parentId: seqGroupId,
                      kind: "sequence",
                      depth: baseDepth + 3,
                      label: sequence.name,
                      nameLower: sequence.name.toLowerCase(),
                      conn,
                      session,
                      schemaName,
                      sequence,
                    });
                  }
                }

                const typesGroupId = `group:types:${schemaKey}`;
                const typesLoaded = meta.typesBySchema?.[schemaName] !== undefined;
                const types = meta.typesBySchema?.[schemaName] ?? [];
                const typesOpen = Boolean(expandedSchemaGroups[typesGroupId]);
                childNodes.push({
                  id: typesGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: conn.engine === "postgres" ? "Types & Enums" : "Types",
                  nameLower: "types enums domains",
                  groupKind: "types",
                  conn,
                  session,
                  schemaName,
                  expanded: typesOpen,
                  loaded: typesLoaded,
                  count: types.length,
                });
                if (typesOpen && typesLoaded) {
                  for (const customType of types) {
                    childNodes.push({
                      id: `type:${schemaKey}:${customType.kind}:${customType.name}`,
                      parentId: typesGroupId,
                      kind: "customType",
                      depth: baseDepth + 3,
                      label: customType.name,
                      nameLower: customType.name.toLowerCase(),
                      conn,
                      session,
                      schemaName,
                      customType,
                    });
                  }
                }
              }

              const trGroupId = `group:triggers:${schemaKey}`;
              const trLoaded = meta.triggersBySchema?.[schemaName] !== undefined;
              const triggers = meta.triggersBySchema?.[schemaName] ?? [];
              const trOpen = Boolean(expandedSchemaGroups[trGroupId]);
              childNodes.push({
                id: trGroupId,
                parentId: schemaNodeId,
                kind: "schemaGroup",
                depth: baseDepth + 2,
                label: "Triggers",
                nameLower: "triggers",
                groupKind: "triggers",
                conn,
                session,
                schemaName,
                expanded: trOpen,
                loaded: trLoaded,
                count: triggers.length,
              });
              if (trOpen && trLoaded) {
                for (const trigger of triggers) {
                  childNodes.push({
                    id: `trigger:${schemaKey}:${trigger.tableName}:${trigger.name}`,
                    parentId: trGroupId,
                    kind: "trigger",
                    depth: baseDepth + 3,
                    label: trigger.name,
                    nameLower: trigger.name.toLowerCase(),
                    conn,
                    session,
                    schemaName,
                    trigger,
                  });
                }
              }

              if (conn.engine !== "sqlite") {
                const rtLoaded = meta.routinesBySchema?.[schemaName] !== undefined;
                const routines = meta.routinesBySchema?.[schemaName] ?? [];
                const functions = routines.filter((r) => r.kind.toUpperCase() === "FUNCTION");
                const procedures = routines.filter((r) => r.kind.toUpperCase() === "PROCEDURE");
                const packages = routines.filter((r) =>
                  r.kind.toUpperCase().startsWith("PACKAGE"),
                );

                const fnGroupId = `group:functions:${schemaKey}`;
                const fnOpen = Boolean(expandedSchemaGroups[fnGroupId]);
                childNodes.push({
                  id: fnGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: "Functions",
                  nameLower: "functions",
                  groupKind: "functions",
                  conn,
                  session,
                  schemaName,
                  expanded: fnOpen,
                  loaded: rtLoaded,
                  count: functions.length,
                });
                if (fnOpen && rtLoaded) {
                  for (const routine of functions) {
                    childNodes.push({
                      id: `routine:${schemaKey}:${routine.kind}:${routine.name}`,
                      parentId: fnGroupId,
                      kind: "routine",
                      depth: baseDepth + 3,
                      label: routine.name,
                      nameLower: routine.name.toLowerCase(),
                      conn,
                      session,
                      schemaName,
                      routine,
                    });
                  }
                }

                const procGroupId = `group:procedures:${schemaKey}`;
                const procOpen = Boolean(expandedSchemaGroups[procGroupId]);
                childNodes.push({
                  id: procGroupId,
                  parentId: schemaNodeId,
                  kind: "schemaGroup",
                  depth: baseDepth + 2,
                  label: "Procedures",
                  nameLower: "procedures stored procedures",
                  groupKind: "procedures",
                  conn,
                  session,
                  schemaName,
                  expanded: procOpen,
                  loaded: rtLoaded,
                  count: procedures.length,
                });
                if (procOpen && rtLoaded) {
                  for (const routine of procedures) {
                    childNodes.push({
                      id: `routine:${schemaKey}:${routine.kind}:${routine.name}`,
                      parentId: procGroupId,
                      kind: "routine",
                      depth: baseDepth + 3,
                      label: routine.name,
                      nameLower: routine.name.toLowerCase(),
                      conn,
                      session,
                      schemaName,
                      routine,
                    });
                  }
                }

                if (conn.engine === "oracle") {
                  const pkgGroupId = `group:packages:${schemaKey}`;
                  const pkgOpen = Boolean(expandedSchemaGroups[pkgGroupId]);
                  childNodes.push({
                    id: pkgGroupId,
                    parentId: schemaNodeId,
                    kind: "schemaGroup",
                    depth: baseDepth + 2,
                    label: "Packages",
                    nameLower: "packages",
                    groupKind: "packages",
                    conn,
                    session,
                    schemaName,
                    expanded: pkgOpen,
                    loaded: rtLoaded,
                    count: packages.length,
                  });
                  if (pkgOpen && rtLoaded) {
                    for (const routine of packages) {
                      childNodes.push({
                        id: `routine:${schemaKey}:${routine.kind}:${routine.name}`,
                        parentId: pkgGroupId,
                        kind: "routine",
                        depth: baseDepth + 3,
                        label: routine.name,
                        nameLower: routine.name.toLowerCase(),
                        conn,
                        session,
                        schemaName,
                        routine,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (needle && !connMatches && childNodes.length === 0) {
        return false;
      }

      out.push({
        id: connNodeId,
        parentId,
        kind: "connection",
        depth: baseDepth,
        label: conn.name,
        nameLower: conn.name.toLowerCase(),
        conn,
        session,
        isConnecting,
        expanded: isExpanded,
        databasePickerInfo: supportsDatabasePicker
          ? { activeDb: activeDbName, count: meta?.databases.length ?? 0 }
          : null,
        schemaCounts:
          totalSchemas > 1 || shownSchemas.length < totalSchemas
            ? { shown: shownSchemas.length, total: totalSchemas }
            : null,
      });
      for (const child of childNodes) out.push(child);
      return true;
    };

    const folderIds = new Set(sortedFolders.map((f) => f.id));

    for (const folder of sortedFolders) {
      const folderNodeId = `folder:${folder.id}`;
      const folderConns = sortedConnections.filter((c) => c.folderId === folder.id);
      const isOpen = expandedFolders[folder.id] ?? true;
      const startLen = out.length;
      out.push({
        id: folderNodeId,
        parentId: null,
        kind: "folder",
        depth: 0,
        label: folder.name,
        nameLower: folder.name.toLowerCase(),
        folder,
        expanded: isOpen,
        connectionCount: folderConns.length,
      });
      if (isOpen || needle) {
        let addedAny = false;
        for (const conn of folderConns) {
          if (pushConnectionSubtree(conn, folderNodeId, 1)) addedAny = true;
        }
        if (needle && !addedAny && !fuzzyMatchLower(folder.name.toLowerCase(), needle)) {
          out.length = startLen;
        }
      }
    }

    // Ungrouped connections
    for (const conn of sortedConnections) {
      if (conn.folderId && folderIds.has(conn.folderId)) continue;
      pushConnectionSubtree(conn, null, 0);
    }

    return out;
  }, [
    sortedFolders,
    sortedConnections,
    sessionByConnId,
    connectingIds,
    expandedFolders,
    expandedConnIds,
    expandedSchemas,
    expandedTables,
    loadingTableIds,
    expandedSchemaGroups,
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

  const setConnExpanded = useCallback(
    (conn: ConnectionConfig, session: ActiveSessionInfo, expanded: boolean) => {
      setExpandedConnIds((p) => ({ ...p, [conn.id]: expanded }));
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

  const handleToggleTableExpand = useCallback(
    (tableNodeId: string, sessionId: string, table: TableSummary, currentlyOpen: boolean) => {
      setExpandedTables((p) => ({ ...p, [tableNodeId]: !currentlyOpen }));
      if (!currentlyOpen) {
        const stKey = `${table.schema ?? ""}.${table.name}`;
        const existing = useSchemaStore.getState().bySession[sessionId]?.structuresByTable?.[stKey];
        if (!existing) {
          setLoadingTableIds((p) => ({ ...p, [tableNodeId]: true }));
          void loadTableStructureCached(sessionId, table.schema ?? null, table.name)
            .catch((err) => {
              setExpandedTables((p) => ({ ...p, [tableNodeId]: false }));
              pushToast({
                kind: "error",
                title: `Failed to load structure for ${table.name}`,
                detail: errorText(err),
              });
            })
            .finally(() => {
              setLoadingTableIds((p) => {
                const next = { ...p };
                delete next[tableNodeId];
                return next;
              });
            });
        }
      }
    },
    [loadTableStructureCached, pushToast],
  );

  const handleToggleSchemaGroup = useCallback(
    (
      groupId: string,
      groupKind: SchemaGroupKind,
      session: ActiveSessionInfo,
      schemaName: string,
      currentlyOpen: boolean,
    ) => {
      setExpandedSchemaGroups((p) => ({ ...p, [groupId]: !currentlyOpen }));
      if (!currentlyOpen) {
        const effectiveSchema = schemaName === "default" ? null : schemaName;
        const meta = useSchemaStore.getState().bySession[session.sessionId];
        if (
          (groupKind === "tables" ||
            groupKind === "views" ||
            groupKind === "materializedViews") &&
          meta?.tablesBySchema?.[schemaName] === undefined
        ) {
          void loadTablesForSchema(session.sessionId, null, effectiveSchema).catch((err) =>
            pushToast({ kind: "error", title: "Failed to load tables", detail: errorText(err) }),
          );
        } else if (groupKind === "sequences" && meta?.sequencesBySchema?.[schemaName] === undefined) {
          void loadSequencesForSchema(session.sessionId, null, effectiveSchema).catch((err) =>
            pushToast({
              kind: "error",
              title: "Failed to load sequences",
              detail: errorText(err),
            }),
          );
        } else if (groupKind === "types" && meta?.typesBySchema?.[schemaName] === undefined) {
          void loadTypesForSchema(session.sessionId, null, effectiveSchema).catch((err) =>
            pushToast({ kind: "error", title: "Failed to load types", detail: errorText(err) }),
          );
        } else if (groupKind === "triggers" && meta?.triggersBySchema?.[schemaName] === undefined) {
          void loadTriggersForSchema(session.sessionId, null, effectiveSchema).catch((err) =>
            pushToast({ kind: "error", title: "Failed to load triggers", detail: errorText(err) }),
          );
        } else if (
          (groupKind === "functions" ||
            groupKind === "procedures" ||
            groupKind === "packages") &&
          meta?.routinesBySchema?.[schemaName] === undefined
        ) {
          void loadRoutinesForSchema(session.sessionId, null, effectiveSchema).catch((err) =>
            pushToast({ kind: "error", title: "Failed to load routines", detail: errorText(err) }),
          );
        }
      }
    },
    [
      loadTablesForSchema,
      loadSequencesForSchema,
      loadTypesForSchema,
      loadTriggersForSchema,
      loadRoutinesForSchema,
      pushToast,
    ],
  );

  const handleShowDdl = async (
    sessionId: string,
    connectionId: string,
    table: TableSummary,
  ) => {
    try {
      const ddl = await api.getDdl(
        sessionId,
        table.kind === "materializedView"
          ? "materializedView"
          : table.kind === "view"
            ? "view"
            : "table",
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
      pushToast({
        kind: "error",
        title: `Failed to load DDL for ${table.name}`,
        detail: errorText(err),
      });
    }
  };

  const handleGenerateSql = async (
    kind: "select" | "insert" | "update" | "delete",
    conn: ConnectionConfig,
    session: ActiveSessionInfo,
    table: TableSummary,
  ) => {
    const structure = await loadTableStructureCached(
      session.sessionId,
      table.schema ?? null,
      table.name,
    ).catch(() => null);
    const sql = buildSqlTemplate(kind, conn.engine, table.schema ?? null, table.name, structure);
    openQueryTab({
      sessionId: session.sessionId,
      connectionId: conn.id,
      title: `${kind.toUpperCase()}: ${table.name}`,
      sql,
    });
  };

  const confirmDeleteConnection = (conn: ConnectionConfig) => {
    requestDangerConfirm({
      title: `Delete connection "${conn.name}"?`,
      description:
        "This removes the saved connection configuration and any stored credentials from the keychain.",
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      environment: conn.environment,
      confirmLabel: "Delete Connection",
      warnings: [
        {
          kind: "DELETE_CONNECTION",
          line: 0,
          reason: "Saved connection and keychain credentials will be permanently deleted.",
          statementPreview: `${conn.engine.toUpperCase()} · ${conn.host ?? conn.filePath ?? ""}`,
        },
      ],
      onConfirm: () => {
        void deleteConnection(conn.id).then(() => {
          pushToast({ kind: "success", title: `Deleted connection "${conn.name}"` });
        });
      },
    });
  };

  const confirmTruncateTable = (
    conn: ConnectionConfig,
    session: ActiveSessionInfo,
    t: TableSummary,
  ) => {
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
          .truncateTable(session.sessionId, t.schema ?? null, t.name, true)
          .then(() => {
            useAuditStore.getState().record({
              connectionName: conn.name,
              environment: conn.environment,
              action: "TRUNCATE",
              summary: `Truncated table ${fullName}`,
              sqlPreview: `TRUNCATE TABLE ${fullName};`,
              status: "success",
            });
            setStatusMessage(`Truncated ${fullName}`);
            pushToast({ kind: "success", title: `Truncated ${fullName}` });
          })
          .catch((err) => {
            pushToast({
              kind: "error",
              title: `Truncate failed: ${fullName}`,
              detail: errorText(err),
            });
          });
      },
    });
  };

  const confirmDropTableOrView = (
    conn: ConnectionConfig,
    session: ActiveSessionInfo,
    t: TableSummary,
  ) => {
    const isView = t.kind === "view" || t.kind === "materializedView";
    const isMatView = t.kind === "materializedView";
    const fullName = t.schema ? `${t.schema}.${t.name}` : t.name;
    const noun = isMatView ? "materialized view" : isView ? "view" : "table";
    const stmtKeyword = isMatView ? "DROP MATERIALIZED VIEW" : isView ? "DROP VIEW" : "DROP TABLE";

    requestDangerConfirm({
      title: `Drop ${noun} "${fullName}"?`,
      description: isView
        ? "This will permanently remove the view definition."
        : "This will permanently remove the table structure and all of its data.",
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: conn.database,
      environment: conn.environment,
      readOnly: conn.readOnly,
      requireTypeObject: conn.environment === "prod" ? t.name : null,
      confirmLabel: isView ? "Drop View" : "Drop Table",
      warnings: [
        {
          kind: "DROP",
          line: 0,
          reason: "DROP permanently removes database objects.",
          statementPreview: `${stmtKeyword} ${fullName};`,
          targetObject: t.name,
        },
      ],
      onConfirm: () => {
        const op = isView
          ? api.dropView(session.sessionId, t.schema ?? null, t.name, isMatView, true)
          : api.dropTable(session.sessionId, t.schema ?? null, t.name, true);
        void op
          .then(async () => {
            useWorkspaceStore.getState().closeTabsForTable(session.sessionId, t.schema ?? null, t.name);
            useAuditStore.getState().record({
              connectionName: conn.name,
              environment: conn.environment,
              action: "DROP",
              summary: `Dropped ${noun} ${fullName}`,
              sqlPreview: `${stmtKeyword} ${fullName};`,
              status: "success",
            });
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

  const confirmDropSchema = (
    conn: ConnectionConfig,
    session: ActiveSessionInfo,
    schemaName: string,
  ) => {
    const isMongo = conn.engine === "mongoDb";
    const noun = isMongo ? "database" : "schema";
    requestDangerConfirm({
      title: `Drop ${noun} "${schemaName}"?`,
      description: `This will permanently delete "${schemaName}" and all objects inside it.`,
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: conn.database,
      environment: conn.environment,
      readOnly: conn.readOnly,
      requireTypeObject: schemaName,
      confirmLabel: isMongo ? "Drop Database" : "Drop Schema",
      warnings: [
        {
          kind: "DROP",
          line: 0,
          reason: `Dropping ${noun} cannot be undone.`,
          statementPreview: isMongo
            ? `db.getSiblingDB("${schemaName}").dropDatabase()`
            : `DROP SCHEMA ${schemaName};`,
          targetObject: schemaName,
        },
      ],
      onConfirm: () => {
        const op = isMongo
          ? api.mongoRunCommand(session.sessionId, schemaName, JSON.stringify({ dropDatabase: 1 }), true)
          : api.dropSchema(session.sessionId, schemaName, true);
        void op
          .then(async () => {
            useAuditStore.getState().record({
              connectionName: conn.name,
              environment: conn.environment,
              action: "DROP",
              summary: `Dropped ${noun} ${schemaName}`,
              sqlPreview: isMongo ? `dropDatabase(${schemaName})` : `DROP SCHEMA ${schemaName};`,
              status: "success",
            });
            await loadSessionMetadata(session.sessionId, true);
            pushToast({ kind: "success", title: `Dropped ${noun} "${schemaName}"` });
          })
          .catch((err) =>
            pushToast({
              kind: "error",
              title: `Failed to drop ${noun} "${schemaName}"`,
              detail: errorText(err),
            }),
          );
      },
    });
  };

  const confirmDropMongoCollection = (
    conn: ConnectionConfig,
    session: ActiveSessionInfo,
    t: TableSummary,
  ) => {
    const db = t.schema ?? conn.database ?? "admin";
    requestDangerConfirm({
      title: `Drop collection "${db}.${t.name}"?`,
      description: "This permanently deletes the collection and all of its documents.",
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color,
      databaseName: db,
      environment: conn.environment,
      readOnly: conn.readOnly,
      requireTypeObject: conn.environment === "prod" ? t.name : null,
      confirmLabel: "Drop Collection",
      warnings: [
        {
          kind: "DROP",
          line: 0,
          reason: "Dropping a MongoDB collection cannot be undone.",
          statementPreview: `db.${t.name}.drop()`,
          targetObject: t.name,
        },
      ],
      onConfirm: () => {
        void api
          .mongoRunCommand(session.sessionId, db, JSON.stringify({ drop: t.name }), true)
          .then(async () => {
            useWorkspaceStore.getState().closeTabsForTable(session.sessionId, db, t.name);
            await loadTablesForSchema(session.sessionId, null, db);
            pushToast({ kind: "success", title: `Dropped collection "${t.name}"` });
          })
          .catch((err) =>
            pushToast({
              kind: "error",
              title: `Failed to drop collection "${t.name}"`,
              detail: errorText(err),
            }),
          );
      },
    });
  };

  const promptCreateFolder = () => {
    setInputPrompt({
      title: "New Connection Folder",
      label: "Folder Name",
      placeholder: "e.g. Production, Analytics, Local",
      confirmLabel: "Create Folder",
      onConfirm: async (name) => {
        await saveFolder({
          id: "",
          name,
          parentId: null,
          sortOrder: folders.length,
        });
        pushToast({ kind: "success", title: `Created folder "${name}"` });
      },
    });
  };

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
      if (current.kind === "folder" && !current.expanded) {
        setExpandedFolders((p) => ({ ...p, [current.folder.id]: true }));
      } else if (current.kind === "connection") {
        if (!current.session) {
          void handleConnect(current.conn);
        } else if (!current.expanded) {
          setConnExpanded(current.conn, current.session, true);
        } else if (
          activeIdx + 1 < flatNodes.length &&
          flatNodes[activeIdx + 1].parentId === current.id
        ) {
          setFocusedId(flatNodes[activeIdx + 1].id);
          virtualizer.scrollToIndex(activeIdx + 1, { align: "auto" });
        }
      } else if (current.kind === "schema") {
        if (!current.expanded) {
          handleToggleSchema(current.session, current.schemaName, false);
        } else if (
          activeIdx + 1 < flatNodes.length &&
          flatNodes[activeIdx + 1].parentId === current.id
        ) {
          setFocusedId(flatNodes[activeIdx + 1].id);
          virtualizer.scrollToIndex(activeIdx + 1, { align: "auto" });
        }
      } else if (current.kind === "schemaGroup") {
        if (!current.expanded) {
          handleToggleSchemaGroup(
            current.id,
            current.groupKind,
            current.session,
            current.schemaName,
            false,
          );
        } else if (
          activeIdx + 1 < flatNodes.length &&
          flatNodes[activeIdx + 1].parentId === current.id
        ) {
          setFocusedId(flatNodes[activeIdx + 1].id);
          virtualizer.scrollToIndex(activeIdx + 1, { align: "auto" });
        }
      } else if (current.kind === "table" && current.conn.engine !== "mongoDb") {
        if (!current.expanded) {
          handleToggleTableExpand(current.id, current.session.sessionId, current.table, false);
        }
      }
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (current.kind === "folder" && current.expanded) {
        setExpandedFolders((p) => ({ ...p, [current.folder.id]: false }));
      } else if (current.kind === "connection" && current.expanded) {
        setExpandedConnIds((p) => ({ ...p, [current.conn.id]: false }));
      } else if (current.kind === "schemaGroup" && current.expanded) {
        setExpandedSchemaGroups((p) => ({ ...p, [current.id]: false }));
      } else if (current.kind === "schema" && current.expanded) {
        handleToggleSchema(current.session, current.schemaName, true);
      } else if (current.kind === "table" && current.expanded) {
        setExpandedTables((p) => ({ ...p, [current.id]: false }));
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
      if (current.kind === "folder") {
        setExpandedFolders((p) => ({ ...p, [current.folder.id]: !current.expanded }));
      } else if (current.kind === "connection") {
        void handleConnect(current.conn);
      } else if (current.kind === "schema") {
        handleToggleSchema(current.session, current.schemaName, current.expanded);
      } else if (current.kind === "schemaGroup") {
        handleToggleSchemaGroup(
          current.id,
          current.groupKind,
          current.session,
          current.schemaName,
          current.expanded,
        );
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
      } else if (current.kind === "trigger") {
        openQueryTab({
          sessionId: current.session.sessionId,
          connectionId: current.conn.id,
          title: `Trigger: ${current.trigger.name}`,
          sql:
            current.trigger.definition ||
            `-- Trigger ${current.trigger.name} (${current.trigger.timing} ${current.trigger.event}) on ${current.trigger.tableName}`,
        });
      } else if (current.kind === "sequence") {
        void api
          .getDdl(
            current.session.sessionId,
            "sequence",
            current.sequence.schema ?? (current.schemaName === "default" ? null : current.schemaName),
            current.sequence.name,
          )
          .then((ddl) => {
            openQueryTab({
              sessionId: current.session.sessionId,
              connectionId: current.conn.id,
              title: `Sequence: ${current.sequence.name}`,
              sql: ddl || `-- Sequence ${current.sequence.name}`,
            });
          })
          .catch(() => undefined);
      } else if (current.kind === "customType") {
        void api
          .getDdl(
            current.session.sessionId,
            "type",
            current.customType.schema ?? (current.schemaName === "default" ? null : current.schemaName),
            current.customType.name,
          )
          .then((ddl) => {
            openQueryTab({
              sessionId: current.session.sessionId,
              connectionId: current.conn.id,
              title: `${current.customType.kind}: ${current.customType.name}`,
              sql:
                ddl ||
                `-- ${current.customType.kind} ${current.customType.name}${current.customType.definition ? `: ${current.customType.definition}` : ""}`,
            });
          })
          .catch(() => undefined);
      } else if (current.kind === "routine") {
        void api
          .getDdl(
            current.session.sessionId,
            current.routine.kind,
            current.schemaName === "default" ? null : current.schemaName,
            current.routine.name,
          )
          .then((ddl) => {
            openQueryTab({
              sessionId: current.session.sessionId,
              connectionId: current.conn.id,
              title: `${current.routine.kind}: ${current.routine.name}`,
              sql: ddl || `-- Definition unavailable for ${current.routine.name}`,
            });
          })
          .catch(() => undefined);
      }
      return;
    }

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

  const handleListContextMenu = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-node-index]");
    const node = el ? flatNodes[Number(el.dataset.nodeIndex)] : undefined;
    if (
      !node ||
      node.kind === "column" ||
      node.kind === "tableSubInfo" ||
      node.kind === "schemaGroup" ||
      node.kind === "trigger" ||
      node.kind === "routine"
    ) {
      e.preventDefault();
      return;
    }
    setContextNode(node);
  };

  const renderContextMenuItems = (node: FlatTreeNode) => {
    if (node.kind === "folder") {
      const { folder } = node;
      return (
        <>
          <ContextMenu.Item
            onSelect={() =>
              setInputPrompt({
                title: `Rename Folder "${folder.name}"`,
                label: "New Folder Name",
                initialValue: folder.name,
                confirmLabel: "Rename",
                onConfirm: async (name) => {
                  await saveFolder({ ...folder, name });
                  pushToast({ kind: "success", title: `Renamed folder to "${name}"` });
                },
              })
            }
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Edit3 className="h-3.5 w-3.5" />
            Rename Folder
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() =>
              requestDangerConfirm({
                title: `Delete folder "${folder.name}"?`,
                description:
                  "Connections inside this folder will NOT be deleted — they will move to the root list.",
                confirmLabel: "Delete Folder",
                warnings: [
                  {
                    kind: "DELETE_FOLDER",
                    line: 0,
                    reason: "Folder will be removed; connections remain intact.",
                    statementPreview: folder.name,
                  },
                ],
                onConfirm: () => {
                  void deleteFolder(folder.id).then(() =>
                    pushToast({ kind: "success", title: `Deleted folder "${folder.name}"` }),
                  );
                },
              })
            }
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete Folder
          </ContextMenu.Item>
        </>
      );
    }

    if (node.kind === "connection") {
      const { conn, session, schemaCounts, databasePickerInfo } = node;
      const isSql = conn.engine !== "mongoDb" && conn.engine !== "redis";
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
              {isSql && !conn.readOnly && (
                <ContextMenu.Item
                  onSelect={() =>
                    openCreateTableModal({
                      sessionId: session.sessionId,
                      schema:
                        schemaBySession[session.sessionId]?.schemas[0]?.name ??
                        (conn.engine === "postgres"
                          ? "public"
                          : conn.engine === "mssql"
                            ? "dbo"
                            : null),
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Plus className="h-3.5 w-3.5 text-primary" />
                  Create Table...
                </ContextMenu.Item>
              )}
              {isSql && !conn.readOnly && conn.engine !== "sqlite" && (
                <ContextMenu.Item
                  onSelect={() =>
                    setInputPrompt({
                      title: `Create Schema on ${conn.name}`,
                      label: conn.engine === "mySql" ? "Database / Schema Name" : "Schema Name",
                      placeholder: "analytics",
                      confirmLabel: "Create",
                      onConfirm: async (name) => {
                        await api.createSchema(session.sessionId, name);
                        await loadSessionMetadata(session.sessionId, true);
                        pushToast({ kind: "success", title: `Created schema "${name}"` });
                      },
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Layers className="h-3.5 w-3.5 text-primary" />
                  Create Schema...
                </ContextMenu.Item>
              )}
              {!conn.readOnly &&
                (conn.engine === "postgres" || conn.engine === "mySql" || conn.engine === "mssql") && (
                  <ContextMenu.Item
                    onSelect={() =>
                      setInputPrompt({
                        title: `Create Database on ${conn.name}`,
                        label: "Database Name",
                        placeholder: "app_db",
                        confirmLabel: "Create Database",
                        onConfirm: async (name) => {
                          await api.createDatabase(session.sessionId, name);
                          await loadSessionMetadata(session.sessionId, true);
                          pushToast({ kind: "success", title: `Created database "${name}"` });
                        },
                      })
                    }
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Database className="h-3.5 w-3.5 text-primary" />
                    Create Database...
                  </ContextMenu.Item>
                )}
              {conn.engine === "mongoDb" && !conn.readOnly && (
                <ContextMenu.Item
                  onSelect={() =>
                    setInputPrompt({
                      title: `Create Collection on ${conn.name}`,
                      description: "Format: database.collection (creates database automatically if new).",
                      label: "Database.Collection",
                      placeholder: `${conn.database ?? "mydb"}.users`,
                      confirmLabel: "Create",
                      onConfirm: async (val) => {
                        const [db, coll] = val.includes(".")
                          ? val.split(".", 2)
                          : [conn.database ?? "test", val];
                        await api.mongoRunCommand(
                          session.sessionId,
                          db.trim(),
                          JSON.stringify({ create: coll.trim() }),
                        );
                        await loadSessionMetadata(session.sessionId, true);
                        pushToast({ kind: "success", title: `Created ${db.trim()}.${coll.trim()}` });
                      },
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Plus className="h-3.5 w-3.5 text-primary" />
                  Create Database / Collection...
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                onSelect={() => void loadSessionMetadata(session.sessionId, true)}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh Metadata
              </ContextMenu.Item>
              {databasePickerInfo && (
                <ContextMenu.Item
                  onSelect={() => setDatabasePicker({ conn, session })}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Database className="h-3.5 w-3.5 text-emerald-500" />
                  Switch Database... ({databasePickerInfo.activeDb || "default"})
                </ContextMenu.Item>
              )}
              {schemaCounts && (
                <ContextMenu.Item
                  onSelect={() => setSchemaPicker({ conn, session })}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Layers className="h-3.5 w-3.5" />
                  Choose {schemaNoun(conn, true)}...
                </ContextMenu.Item>
              )}
              {isSql && (
                <>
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
                  <ContextMenu.Item
                    onSelect={() =>
                      openMonitorTab({
                        sessionId: session.sessionId,
                        connectionId: conn.id,
                        title: `Monitor: ${conn.name}`,
                      })
                    }
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Activity className="h-3.5 w-3.5 text-emerald-500" />
                    Server Monitor (Sessions / Sizes / Users)
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() => setSchemaCompareOpen(true)}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <GitCompareArrows className="h-3.5 w-3.5 text-violet-500" />
                    Schema Compare / Diff...
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() => setDataCompareOpen(true)}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <GitCompare className="h-3.5 w-3.5 text-primary" />
                    Data Compare (Row Diff)...
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() =>
                      openQueryBuilderTab({
                        sessionId: session.sessionId,
                        connectionId: conn.id,
                        title: `Query Builder: ${conn.name}`,
                      })
                    }
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Wand2 className="h-3.5 w-3.5 text-primary" />
                    Visual Query Builder
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() => setGlobalSearchOpen(true)}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Search className="h-3.5 w-3.5 text-primary" />
                    Global Schema & Data Search...
                  </ContextMenu.Item>
                </>
              )}
              <ContextMenu.Item
                onSelect={() =>
                  openBackupRestoreModal({
                    sessionId: session.sessionId,
                    connectionId: conn.id,
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <DatabaseBackup className="h-3.5 w-3.5 text-emerald-500" />
                Backup / Restore CLI Helper...
              </ContextMenu.Item>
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
                onSelect={() => {
                  void reconnectSession(session.sessionId)
                    .then(() =>
                      pushToast({ kind: "success", title: `Reconnected to ${conn.name}` }),
                    )
                    .catch((err) =>
                      pushToast({
                        kind: "error",
                        title: `Reconnect failed: ${conn.name}`,
                        detail: errorText(err),
                      }),
                    );
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <RefreshCw className="h-3.5 w-3.5 text-amber-500" />
                {t("session.reconnect")}
              </ContextMenu.Item>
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
            onSelect={() =>
              void duplicateConnection(conn).then((dup) =>
                pushToast({ kind: "success", title: `Duplicated as "${dup.name}"` }),
              )
            }
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Copy className="h-3.5 w-3.5" />
            Duplicate Connection
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() => {
              const uri = buildConnectionUri(conn);
              void navigator.clipboard.writeText(uri);
              pushToast({ kind: "success", title: "Copied connection URI", detail: uri });
            }}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Link2 className="h-3.5 w-3.5" />
            Copy Connection URI
          </ContextMenu.Item>
          {folders.length > 0 && (
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted">
                <span className="flex items-center gap-2">
                  <Folder className="h-3.5 w-3.5" />
                  Move to Folder
                </span>
                <span className="text-[10px] text-muted">▸</span>
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className="z-50 min-w-36 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                  <ContextMenu.Item
                    onSelect={() => void saveConnection({ ...conn, folderId: null })}
                    className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    (No Folder / Root)
                  </ContextMenu.Item>
                  {sortedFolders.map((f) => (
                    <ContextMenu.Item
                      key={f.id}
                      onSelect={() => void saveConnection({ ...conn, folderId: f.id })}
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                    >
                      {f.name}
                    </ContextMenu.Item>
                  ))}
                </ContextMenu.SubContent>
              </ContextMenu.Portal>
            </ContextMenu.Sub>
          )}
          {profiles.length > 1 && (
            <ContextMenu.Sub>
              <ContextMenu.SubTrigger className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted">
                <span className="flex items-center gap-2">
                  <FolderKanban className="h-3.5 w-3.5" />
                  Workspace Profile ({profileByConnectionId[conn.id] ?? "Default"})
                </span>
                <span className="text-[10px] text-muted">▸</span>
              </ContextMenu.SubTrigger>
              <ContextMenu.Portal>
                <ContextMenu.SubContent className="z-50 min-w-36 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                  {profiles.map((p) => (
                    <ContextMenu.Item
                      key={p}
                      onSelect={() => {
                        assignConnectionProfile(conn.id, p);
                        pushToast({
                          kind: "success",
                          title: `Assigned "${conn.name}" to profile "${p}"`,
                        });
                      }}
                      className="cursor-pointer rounded px-2 py-1.5 hover:bg-surface-muted"
                    >
                      {p}
                    </ContextMenu.Item>
                  ))}
                </ContextMenu.SubContent>
              </ContextMenu.Portal>
            </ContextMenu.Sub>
          )}
          <ContextMenu.Item
            onSelect={() => confirmDeleteConnection(conn)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete Connection...
          </ContextMenu.Item>
        </>
      );
    }

    if (node.kind === "schema") {
      const { conn, session, schemaName } = node;
      const effectiveSchema = schemaName === "default" ? null : schemaName;
      if (conn.engine === "mongoDb") {
        return (
          <>
            {!conn.readOnly && (
              <ContextMenu.Item
                onSelect={() =>
                  setInputPrompt({
                    title: `Create Collection in "${schemaName}"`,
                    label: "Collection Name",
                    placeholder: "orders",
                    confirmLabel: "Create Collection",
                    onConfirm: async (name) => {
                      await api.mongoRunCommand(
                        session.sessionId,
                        schemaName,
                        JSON.stringify({ create: name }),
                      );
                      await loadTablesForSchema(session.sessionId, null, schemaName);
                      pushToast({ kind: "success", title: `Created collection "${name}"` });
                    },
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <Plus className="h-3.5 w-3.5 text-primary" />
                Create Collection...
              </ContextMenu.Item>
            )}
            <ContextMenu.Item
              onSelect={() => void loadTablesForSchema(session.sessionId, null, schemaName)}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh Collections
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={() => void navigator.clipboard.writeText(schemaName)}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy Name
            </ContextMenu.Item>
            {!conn.readOnly && (
              <>
                <ContextMenu.Separator className="my-1 h-px bg-border" />
                <ContextMenu.Item
                  onSelect={() => confirmDropSchema(conn, session, schemaName)}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Drop Database...
                </ContextMenu.Item>
              </>
            )}
          </>
        );
      }

      return (
        <>
          {!conn.readOnly && (
            <>
              <ContextMenu.Item
                onSelect={() =>
                  openCreateTableModal({
                    sessionId: session.sessionId,
                    schema: effectiveSchema,
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <Plus className="h-3.5 w-3.5 text-primary" />
                Create Table...
              </ContextMenu.Item>
              <ContextMenu.Item
                onSelect={() =>
                  openObjectDesignerModal({
                    sessionId: session.sessionId,
                    schema: effectiveSchema,
                    initialKind: "view",
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                Create Object (View / Trigger / Fn / Seq / Enum)...
              </ContextMenu.Item>
              <ContextMenu.Item
                onSelect={() => {
                  const prefix = effectiveSchema ? `${quoteIdent(conn.engine, effectiveSchema)}.` : "";
                  openQueryTab({
                    sessionId: session.sessionId,
                    connectionId: conn.id,
                    title: `Create View (${schemaName})`,
                    sql: `CREATE VIEW ${prefix}${quoteIdent(conn.engine, "new_view")} AS\nSELECT 1 AS id;\n`,
                  });
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <Eye className="h-3.5 w-3.5 text-sky-500" />
                Create View (SQL)...
              </ContextMenu.Item>
              {conn.engine !== "sqlite" && (
                <ContextMenu.Item
                  onSelect={() =>
                    setInputPrompt({
                      title: `Create Schema on ${conn.name}`,
                      label: conn.engine === "mySql" ? "Database / Schema Name" : "Schema Name",
                      placeholder: "new_schema",
                      confirmLabel: "Create Schema",
                      onConfirm: async (name) => {
                        await api.createSchema(session.sessionId, name);
                        await loadSessionMetadata(session.sessionId, true);
                        pushToast({ kind: "success", title: `Created schema "${name}"` });
                      },
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Layers className="h-3.5 w-3.5 text-primary" />
                  Create Schema...
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                onSelect={() =>
                  openImportExportModal({
                    mode: "importNewTable",
                    sessionId: session.sessionId,
                    schema: effectiveSchema,
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-500" />
                Import File to New Table...
              </ContextMenu.Item>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
            </>
          )}
          <ContextMenu.Item
            onSelect={() => {
              const switchSql = effectiveSchema
                ? buildSwitchContextSql(conn.engine, effectiveSchema, "schema")
                : null;
              openQueryTab({
                sessionId: session.sessionId,
                connectionId: conn.id,
                title: `Query (${schemaName})`,
                sql: switchSql ? `${switchSql}\n` : "",
              });
            }}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <FileCode2 className="h-3.5 w-3.5 text-primary" />
            New SQL Query in Schema
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() => void loadTablesForSchema(session.sessionId, null, effectiveSchema)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh Schema
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={async () => {
              const tables =
                schemaBySession[session.sessionId]?.tablesBySchema[schemaName] ??
                (await loadTablesForSchema(session.sessionId, null, effectiveSchema));
              const diagramId = openDiagramTab({
                sessionId: session.sessionId,
                connectionId: conn.id,
                title: `Diagram: ${schemaName}`,
              });
              const refs = tables
                .filter((t) => t.kind === "table")
                .slice(0, 30)
                .map((t) => ({ schema: t.schema ?? null, name: t.name }));
              if (refs.length > 0) {
                void useDiagramStore.getState().addTables(diagramId, session.sessionId, refs);
              }
            }}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Network className="h-3.5 w-3.5 text-violet-500" />
            Show Schema ER Diagram
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() =>
              openSchemaDumpModal({
                sessionId: session.sessionId,
                schema: effectiveSchema,
              })
            }
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Download className="h-3.5 w-3.5" />
            Export Schema SQL Dump...
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() => void navigator.clipboard.writeText(schemaName)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Copy className="h-3.5 w-3.5" />
            Copy Name
          </ContextMenu.Item>
          {!conn.readOnly && conn.engine !== "sqlite" && effectiveSchema && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              <ContextMenu.Item
                onSelect={() => confirmDropSchema(conn, session, schemaName)}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Drop Schema...
              </ContextMenu.Item>
            </>
          )}
        </>
      );
    }

    if (node.kind === "table") {
      const { conn, session, table: t } = node;
      if (conn.engine === "mongoDb") {
        const db = t.schema ?? conn.database ?? "admin";
        return (
          <>
            <ContextMenu.Item
              onSelect={() => openTableNode(conn, session, t, false)}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <FolderOpen className="h-3.5 w-3.5 text-primary" />
              Open Documents
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={() =>
                openImportExportModal({
                  mode: "export",
                  sessionId: session.sessionId,
                  schema: db,
                  table: t.name,
                })
              }
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Download className="h-3.5 w-3.5" />
              Export Collection (Stream)
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={() => void navigator.clipboard.writeText(t.name)}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy Name
            </ContextMenu.Item>
            {!conn.readOnly && (
              <>
                <ContextMenu.Separator className="my-1 h-px bg-border" />
                <ContextMenu.Item
                  onSelect={() =>
                    setInputPrompt({
                      title: `Rename Collection "${t.name}"`,
                      label: "New Collection Name",
                      initialValue: t.name,
                      confirmLabel: "Rename",
                      onConfirm: async (nextName) => {
                        await api.mongoRunCommand(
                          session.sessionId,
                          "admin",
                          JSON.stringify({
                            renameCollection: `${db}.${t.name}`,
                            to: `${db}.${nextName}`,
                          }),
                        );
                        await loadTablesForSchema(session.sessionId, null, db);
                        pushToast({ kind: "success", title: `Renamed collection to "${nextName}"` });
                      },
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  Rename Collection...
                </ContextMenu.Item>
                <ContextMenu.Item
                  onSelect={() => confirmDropMongoCollection(conn, session, t)}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Drop Collection...
                </ContextMenu.Item>
              </>
            )}
          </>
        );
      }

      const isView = t.kind === "view" || t.kind === "materializedView";
      const qualified = t.schema ? `${t.schema}.${t.name}` : t.name;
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
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Table2 className="h-3.5 w-3.5 text-primary" />
            Select Top 100 (Data)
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
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Wrench className="h-3.5 w-3.5 text-amber-500" />
            View / Edit Structure
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() =>
              handleToggleTableExpand(node.id, session.sessionId, t, node.expanded)
            }
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <ListTree className="h-3.5 w-3.5" />
            {node.expanded ? "Collapse Columns" : "Inspect Columns Inline"}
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
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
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
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Plus className="h-3.5 w-3.5 text-primary" />
              Add to Active Diagram
            </ContextMenu.Item>
          )}
          <ContextMenu.Item
            onSelect={() => void handleShowDdl(session.sessionId, conn.id, t)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Code2 className="h-3.5 w-3.5" />
            Show DDL
          </ContextMenu.Item>

          <ContextMenu.Sub>
            <ContextMenu.SubTrigger className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted">
              <span className="flex items-center gap-2">
                <FileCode2 className="h-3.5 w-3.5" />
                Generate SQL
              </span>
              <span className="text-[10px] text-muted">▸</span>
            </ContextMenu.SubTrigger>
            <ContextMenu.Portal>
              <ContextMenu.SubContent className="z-50 min-w-36 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                {(["select", "insert", "update", "delete"] as const).map((kind) => (
                  <ContextMenu.Item
                    key={kind}
                    onSelect={() => void handleGenerateSql(kind, conn, session, t)}
                    className="cursor-pointer rounded px-2 py-1.5 uppercase hover:bg-surface-muted"
                  >
                    {kind} Template
                  </ContextMenu.Item>
                ))}
              </ContextMenu.SubContent>
            </ContextMenu.Portal>
          </ContextMenu.Sub>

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
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Download className="h-3.5 w-3.5" />
            Export Data (Stream)
          </ContextMenu.Item>
          {!isView && !conn.readOnly && (
            <>
              <ContextMenu.Item
                onSelect={() =>
                  openImportExportModal({
                    mode: "import",
                    sessionId: session.sessionId,
                    schema: t.schema ?? null,
                    table: t.name,
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                Import Data (CSV/JSON/XLSX)
              </ContextMenu.Item>
              <ContextMenu.Item
                onSelect={() =>
                  openMockDataModal({
                    sessionId: session.sessionId,
                    schema: t.schema ?? null,
                    table: t.name,
                  })
                }
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
              >
                <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                Generate Mock Data...
              </ContextMenu.Item>
            </>
          )}
          <ContextMenu.Item
            onSelect={() => setDataCompareOpen(true)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <GitCompare className="h-3.5 w-3.5 text-primary" />
            Compare Data With...
          </ContextMenu.Item>
          <ContextMenu.Item
            onSelect={() => void navigator.clipboard.writeText(t.name)}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
          >
            <Copy className="h-3.5 w-3.5" />
            Copy Name
          </ContextMenu.Item>
          {t.schema && (
            <ContextMenu.Item
              onSelect={() => void navigator.clipboard.writeText(qualified)}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy Qualified ({qualified})
            </ContextMenu.Item>
          )}

          {!conn.readOnly && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              {!isView && (
                <>
                  <ContextMenu.Item
                    onSelect={() =>
                      setInputPrompt({
                        title: `Rename Table "${t.name}"`,
                        label: "New Table Name",
                        initialValue: t.name,
                        confirmLabel: "Rename Table",
                        onConfirm: async (nextName) => {
                          const stmts = await api.previewAlterTable(session.sessionId, {
                            schema: t.schema ?? null,
                            table: t.name,
                            operations: [{ op: "renameTable", new_name: nextName }],
                          });
                          await api.applyDdlStatements(session.sessionId, stmts);
                          renameTableTabs(session.sessionId, t.schema ?? null, t.name, nextName);
                          await loadSessionMetadata(session.sessionId, true);
                          pushToast({ kind: "success", title: `Renamed "${t.name}" → "${nextName}"` });
                        },
                      })
                    }
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                    Rename Table...
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() =>
                      setInputPrompt({
                        title: `Duplicate Table "${t.name}"`,
                        label: "New Table Name",
                        initialValue: `${t.name}_copy`,
                        checkboxLabel: "Copy table rows as well",
                        checkboxDefault: true,
                        confirmLabel: "Duplicate",
                        onConfirm: async (targetName, includeData) => {
                          await api.duplicateTable(
                            session.sessionId,
                            t.schema ?? null,
                            t.name,
                            targetName,
                            includeData,
                          );
                          await loadSessionMetadata(session.sessionId, true);
                          pushToast({
                            kind: "success",
                            title: `Duplicated "${t.name}" → "${targetName}"`,
                          });
                        },
                      })
                    }
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-muted"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Duplicate Table...
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    onSelect={() => confirmTruncateTable(conn, session, t)}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-warning hover:bg-warning/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Truncate Table...
                  </ContextMenu.Item>
                </>
              )}
              <ContextMenu.Item
                onSelect={() => confirmDropTableOrView(conn, session, t)}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-danger hover:bg-danger/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {isView ? "Drop View..." : "Drop Table..."}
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
          {t("app.explorer")}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            onClick={promptCreateFolder}
            title="New Connection Folder"
            aria-label="New Connection Folder"
          >
            <FolderPlus className="h-3.5 w-3.5 text-muted" />
          </Button>
          <Button
            variant="primary"
            size="xs"
            onClick={() => openConnectionModal(null)}
            title="New Connection"
            aria-label="New Connection"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("app.new")}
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
            placeholder={t("tree.filterPlaceholder")}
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
        {sortedConnections.length === 0 && sortedFolders.length === 0 ? (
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
                  const indentPx = node.depth * 14;

                  if (node.kind === "folder") {
                    return (
                      <div
                        key={node.id}
                        data-node-index={vItem.index}
                        role="treeitem"
                        aria-level={1}
                        aria-expanded={node.expanded}
                        aria-selected={isFocused}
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
                            setExpandedFolders((p) => ({
                              ...p,
                              [node.folder.id]: !node.expanded,
                            }));
                          }}
                          className={cn(
                            "flex h-full w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] font-semibold text-foreground/85 hover:bg-surface-muted",
                            isFocused && "bg-primary/15 text-foreground",
                          )}
                        >
                          {node.expanded ? (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" />
                          )}
                          {node.expanded ? (
                            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          ) : (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          )}
                          <span className="truncate">{node.label}</span>
                          <span className="ml-auto text-[10px] text-muted">
                            {node.connectionCount}
                          </span>
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "connection") {
                    const {
                      conn,
                      session,
                      isConnecting,
                      expanded,
                      databasePickerInfo,
                      schemaCounts,
                    } = node;
                    return (
                      <div
                        key={node.id}
                        data-node-index={vItem.index}
                        role="treeitem"
                        aria-level={node.depth + 1}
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
                          paddingLeft: indentPx,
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
                            conn.color ? { borderLeft: `3px solid ${conn.color}` } : undefined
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
                        {session && databasePickerInfo && (
                          <button
                            type="button"
                            onClick={() => setDatabasePicker({ conn, session })}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                            }}
                            title={`Switch database (current: ${databasePickerInfo.activeDb || "default"} · ${databasePickerInfo.count} databases)`}
                            aria-label={`Switch database of ${conn.name}`}
                            className="flex h-full shrink-0 items-center justify-center rounded px-1 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
                          >
                            <Database className="h-3 w-3" />
                          </button>
                        )}
                        {session && schemaCounts && (
                          <button
                            type="button"
                            onClick={() => setSchemaPicker({ conn, session })}
                            onKeyDown={(e) => {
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
                        data-node-index={vItem.index}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        aria-expanded={node.expanded}
                        aria-selected={isFocused}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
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
                            <span className="ml-auto text-[10px] opacity-75">
                              {node.tableCount}
                            </span>
                          ) : node.expanded ? (
                            <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin" />
                          ) : null}
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "table") {
                    const { conn, session, table: t } = node;
                    const canExpand = conn.engine !== "mongoDb";
                    return (
                      <div
                        key={node.id}
                        data-node-index={vItem.index}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        aria-expanded={canExpand ? node.expanded : undefined}
                        aria-selected={isFocused}
                        className="flex items-center"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
                        }}
                      >
                        {canExpand && (
                          <button
                            type="button"
                            aria-label={`Expand ${t.name} columns`}
                            title="Inspect columns & keys without loading rows"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleTableExpand(
                                node.id,
                                session.sessionId,
                                t,
                                node.expanded,
                              );
                            }}
                            className="flex h-full w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-muted hover:text-foreground"
                          >
                            {node.structureLoading ? (
                              <Loader2 className="h-3 w-3 animate-spin text-primary" />
                            ) : node.expanded ? (
                              <ChevronDown className="h-3 w-3" />
                            ) : (
                              <ChevronRight className="h-3 w-3" />
                            )}
                          </button>
                        )}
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
                            if (tableClickAction === "select") return;
                            if (tableClickAction === "structure" && conn.engine !== "mongoDb") {
                              openStructureTab({
                                sessionId: session.sessionId,
                                connectionId: conn.id,
                                schema: t.schema ?? null,
                                table: t.name,
                              });
                              return;
                            }
                            openTableNode(conn, session, t, true);
                          }}
                          onDoubleClick={() => {
                            setFocusedId(node.id);
                            openTableNode(conn, session, t, false);
                          }}
                          title={
                            t.isPartitioned
                              ? `${t.name} — Partitioned Table${t.comment ? ` — ${t.comment}` : ""}`
                              : t.partitionParent
                                ? `${t.name} — Partition of ${t.partitionParent}${t.comment ? ` — ${t.comment}` : ""}`
                                : t.comment
                                  ? `${t.name} — ${t.comment}`
                                  : t.name
                          }
                          className={cn(
                            "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded px-1 text-left text-foreground/90 hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-primary/50",
                            isFocused && "bg-primary/15 text-foreground font-medium",
                          )}
                        >
                          {t.kind === "collection" ? (
                            <Folder className="h-3 w-3 shrink-0 text-amber-500" />
                          ) : t.kind === "materializedView" ? (
                            <Layers className="h-3 w-3 shrink-0 text-teal-500" />
                          ) : t.kind === "view" ? (
                            <Eye className="h-3 w-3 shrink-0 text-emerald-500" />
                          ) : t.isPartitioned ? (
                            <Layers className="h-3 w-3 shrink-0 text-violet-500" />
                          ) : (
                            <Table2 className="h-3 w-3 shrink-0 text-muted" />
                          )}
                          <span className="truncate">{t.name}</span>
                          {t.isPartitioned && (
                            <span
                              title="Partitioned parent table (open Structure → Partitions to view child partitions)"
                              className="ml-auto shrink-0 rounded border border-violet-500/40 bg-violet-500/10 px-1 py-0 text-[9px] font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-300"
                            >
                              PART
                            </span>
                          )}
                          {!t.isPartitioned && t.partitionParent && (
                            <span
                              title={`Child partition of ${t.partitionParent}`}
                              className="ml-auto max-w-20 shrink-0 truncate rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0 text-[9px] font-medium text-amber-700 dark:text-amber-300"
                            >
                              ↳ {t.partitionParent.includes(".") ? t.partitionParent.split(".").pop() : t.partitionParent}
                            </span>
                          )}
                          {t.kind === "collection" && t.rowCountEstimate != null && (
                            <span className="ml-auto shrink-0 text-[10px] text-muted">
                              {t.rowCountEstimate.toLocaleString()}
                            </span>
                          )}
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "column") {
                    const col = node.column;
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx + 6,
                        }}
                        title={`${col.name}: ${col.dataType}${col.nullable ? " NULL" : " NOT NULL"}${node.fkTarget ? ` → ${node.fkTarget}` : ""}${col.comment ? `\n${col.comment}` : ""}`}
                        className="flex items-center justify-between gap-1.5 pr-2 text-[11px] text-foreground/80"
                      >
                        <span className="flex min-w-0 items-center gap-1">
                          {col.isPrimaryKey ? (
                            <KeyRound className="h-3 w-3 shrink-0 text-amber-500" />
                          ) : node.isFk ? (
                            <Link2 className="h-3 w-3 shrink-0 text-sky-500" />
                          ) : (
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-border" />
                          )}
                          <span className="truncate">{col.name}</span>
                        </span>
                        <span className="shrink-0 truncate text-[10px] text-muted">
                          {col.dataType}
                        </span>
                      </div>
                    );
                  }

                  if (node.kind === "tableSubInfo") {
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx + 6,
                        }}
                        title={`${node.label} (${node.detail})`}
                        className="flex items-center justify-between gap-1.5 pr-2 text-[10.5px] text-muted"
                      >
                        <span className="flex min-w-0 items-center gap-1">
                          {node.subKind === "trigger" ? (
                            <Zap className="h-3 w-3 shrink-0 text-amber-500" />
                          ) : node.subKind === "fk" ? (
                            <Link2 className="h-3 w-3 shrink-0 text-sky-500" />
                          ) : (
                            <KeyRound className="h-3 w-3 shrink-0 text-violet-500" />
                          )}
                          <span className="truncate">{node.label}</span>
                        </span>
                        <span className="max-w-28 shrink-0 truncate opacity-80">{node.detail}</span>
                      </div>
                    );
                  }

                  if (node.kind === "schemaGroup") {
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        aria-expanded={node.expanded}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            handleToggleSchemaGroup(
                              node.id,
                              node.groupKind,
                              node.session,
                              node.schemaName,
                              node.expanded,
                            )
                          }
                          className="flex h-full w-full items-center gap-1 rounded px-1.5 text-[11px] font-medium text-muted hover:bg-surface-muted hover:text-foreground"
                        >
                          {node.expanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0" />
                          )}
                          {node.groupKind === "tables" ? (
                            <Table2 className="h-3 w-3 shrink-0 text-sky-500" />
                          ) : node.groupKind === "views" ? (
                            <Eye className="h-3 w-3 shrink-0 text-emerald-500" />
                          ) : node.groupKind === "materializedViews" ? (
                            <Layers className="h-3 w-3 shrink-0 text-teal-500" />
                          ) : node.groupKind === "sequences" ? (
                            <Hash className="h-3 w-3 shrink-0 text-indigo-500" />
                          ) : node.groupKind === "types" ? (
                            <Braces className="h-3 w-3 shrink-0 text-pink-500" />
                          ) : node.groupKind === "triggers" ? (
                            <Zap className="h-3 w-3 shrink-0 text-amber-500" />
                          ) : node.groupKind === "procedures" ? (
                            <Workflow className="h-3 w-3 shrink-0 text-fuchsia-500" />
                          ) : node.groupKind === "packages" ? (
                            <Package className="h-3 w-3 shrink-0 text-orange-500" />
                          ) : (
                            <FunctionSquare className="h-3 w-3 shrink-0 text-violet-500" />
                          )}
                          <span className="truncate">{node.label}</span>
                          {node.loaded && (
                            <span className="ml-auto text-[10px] opacity-75">{node.count}</span>
                          )}
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "sequence") {
                    const seq = node.sequence;
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
                        }}
                      >
                        <button
                          type="button"
                          onClick={async () => {
                            const ddl = await api
                              .getDdl(
                                node.session.sessionId,
                                "sequence",
                                seq.schema ?? (node.schemaName === "default" ? null : node.schemaName),
                                seq.name,
                              )
                              .catch(
                                () =>
                                  `-- Sequence ${seq.name}${seq.startValue ? ` START ${seq.startValue}` : ""}${seq.incrementBy ? ` INCREMENT ${seq.incrementBy}` : ""}`,
                              );
                            openQueryTab({
                              sessionId: node.session.sessionId,
                              connectionId: node.conn.id,
                              title: `Sequence: ${seq.name}`,
                              sql: ddl,
                            });
                          }}
                          title={`Sequence ${seq.name}${seq.lastValue ? ` · last=${seq.lastValue}` : ""}${seq.incrementBy ? ` · inc=${seq.incrementBy}` : ""}`}
                          className="flex h-full w-full items-center justify-between gap-1 rounded px-1.5 text-left text-[11px] text-foreground/85 hover:bg-surface-muted"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <Hash className="h-3 w-3 shrink-0 text-indigo-500" />
                            <span className="truncate">{seq.name}</span>
                          </span>
                          {seq.lastValue != null && (
                            <span className="shrink-0 text-[10px] text-muted">
                              #{seq.lastValue}
                            </span>
                          )}
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "customType") {
                    const ct = node.customType;
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
                        }}
                      >
                        <button
                          type="button"
                          onClick={async () => {
                            const ddl = await api
                              .getDdl(
                                node.session.sessionId,
                                "type",
                                ct.schema ?? (node.schemaName === "default" ? null : node.schemaName),
                                ct.name,
                              )
                              .catch(
                                () =>
                                  `-- ${ct.kind} ${ct.name}${ct.definition ? `\n-- ${ct.definition}` : ""}`,
                              );
                            openQueryTab({
                              sessionId: node.session.sessionId,
                              connectionId: node.conn.id,
                              title: `${ct.kind}: ${ct.name}`,
                              sql: ddl,
                            });
                          }}
                          title={`${ct.kind} ${ct.name}${ct.definition ? `: ${ct.definition}` : ""}`}
                          className="flex h-full w-full items-center justify-between gap-1 rounded px-1.5 text-left text-[11px] text-foreground/85 hover:bg-surface-muted"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <Braces className="h-3 w-3 shrink-0 text-pink-500" />
                            <span className="truncate">{ct.name}</span>
                          </span>
                          <span className="shrink-0 text-[10px] uppercase text-muted">
                            {ct.kind}
                          </span>
                        </button>
                      </div>
                    );
                  }

                  if (node.kind === "trigger") {
                    return (
                      <div
                        key={node.id}
                        role="treeitem"
                        aria-level={node.depth + 1}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vItem.size,
                          transform: `translateY(${vItem.start}px)`,
                          paddingLeft: indentPx,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            openQueryTab({
                              sessionId: node.session.sessionId,
                              connectionId: node.conn.id,
                              title: `Trigger: ${node.trigger.name}`,
                              sql:
                                node.trigger.definition ||
                                `-- Trigger ${node.trigger.name} (${node.trigger.timing} ${node.trigger.event} ON ${node.trigger.tableName})`,
                            })
                          }
                          title={`${node.trigger.timing} ${node.trigger.event} ON ${node.trigger.tableName}`}
                          className="flex h-full w-full items-center justify-between gap-1 rounded px-1.5 text-left text-[11px] text-foreground/85 hover:bg-surface-muted"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <Zap className="h-3 w-3 shrink-0 text-amber-500" />
                            <span className="truncate">{node.trigger.name}</span>
                          </span>
                          <span className="shrink-0 text-[10px] text-muted">
                            {node.trigger.tableName}
                          </span>
                        </button>
                      </div>
                    );
                  }

                  // Routine (Function / Stored Procedure)
                  return (
                    <div
                      key={node.id}
                      role="treeitem"
                      aria-level={node.depth + 1}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: vItem.size,
                        transform: `translateY(${vItem.start}px)`,
                        paddingLeft: indentPx,
                      }}
                    >
                      <button
                        type="button"
                        onClick={async () => {
                          const ddl = await api
                            .getDdl(
                              node.session.sessionId,
                              node.routine.kind.toLowerCase(),
                              node.routine.schema ?? null,
                              node.routine.name,
                            )
                            .catch(
                              () =>
                                `-- ${node.routine.kind} ${node.routine.name}${node.routine.returnType ? ` RETURNS ${node.routine.returnType}` : ""}`,
                            );
                          openQueryTab({
                            sessionId: node.session.sessionId,
                            connectionId: node.conn.id,
                            title: `${node.routine.kind}: ${node.routine.name}`,
                            sql: ddl,
                          });
                        }}
                        className="flex h-full w-full items-center justify-between gap-1 rounded px-1.5 text-left text-[11px] text-foreground/85 hover:bg-surface-muted"
                      >
                        <span className="flex min-w-0 items-center gap-1">
                          <FunctionSquare className="h-3 w-3 shrink-0 text-violet-500" />
                          <span className="truncate">{node.routine.name}</span>
                        </span>
                        <span className="shrink-0 text-[10px] uppercase text-muted">
                          {node.routine.kind}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </ContextMenu.Trigger>

            <ContextMenu.Portal>
              <ContextMenu.Content className="z-50 min-w-48 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                {contextNode && renderContextMenuItems(contextNode)}
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        )}
      </div>

      <DatabasePickerModal target={databasePicker} onClose={() => setDatabasePicker(null)} />
      <SchemaPickerModal target={schemaPicker} onClose={() => setSchemaPicker(null)} />
      <InputPromptModal prompt={inputPrompt} onClose={() => setInputPrompt(null)} />
    </div>
  );
});
