import { Link2, Loader2, Network, Plus, Save } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AddTablesModal } from "../components/Diagram/AddTablesModal";
import { CodeExportModal } from "../components/Diagram/CodeExportModal";
import {
  DiagramCanvas,
  ZOOM_MAX,
  ZOOM_MIN,
  type NodeContextActions,
} from "../components/Diagram/DiagramCanvas";
import {
  DiagramToolbar,
  type DiagramExportFormat,
} from "../components/Diagram/DiagramToolbar";
import { Button, Input, ModalDialog, Select } from "../components/ui/primitives";
import { buildDiagramModel } from "../diagram/adapter";
import { svgToPngBase64, toDbml, toMermaid, toStandaloneSvg } from "../diagram/export";
import { buildEdges, getBounds } from "../diagram/geometry";
import { autoLayout, buildNodes } from "../diagram/layout";
import type { DiagramEdge, DiagramNode, Point, Positions, Viewport } from "../diagram/types";
import { api, type TableRef, type TableStructure } from "../lib/bindings";
import { errorText } from "../lib/format";
import { useAuditStore } from "../stores/useAuditStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useDiagramStore } from "../stores/useDiagramStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../stores/useWorkspaceStore";

const INITIAL_VIEWPORT: Viewport = { x: 48, y: 64, zoom: 1 };

function fallbackBrowserDownload(content: string, filename: string, mime: string, isBase64 = false) {
  let blob: Blob;
  if (isBase64) {
    const bin = atob(content);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    blob = new Blob([bytes], { type: mime });
  } else {
    blob = new Blob([content], { type: mime });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function saveExportedContent(
  content: string,
  defaultName: string,
  extension: string,
  mime: string,
  isBase64 = false,
): Promise<boolean> {
  try {
    const chosen = await api.pickSaveFile(defaultName, extension.toUpperCase(), [extension]);
    if (!chosen) return false;
    await api.writeExportFile(chosen, content, isBase64);
    return true;
  } catch {
    // Fallback when running in plain Vite browser preview without Tauri runtime.
    fallbackBrowserDownload(content, defaultName, mime, isBase64);
    return true;
  }
}

export function DiagramTab({ tab, isDark }: { tab: WorkspaceTab; isDark: boolean }) {
  const diagramState = useDiagramStore((s) => s.byTab[tab.id]);
  const allSavedDiagrams = useDiagramStore((s) => s.savedDiagrams);
  const ensureTab = useDiagramStore((s) => s.ensureTab);
  const addTables = useDiagramStore((s) => s.addTables);
  const addRelatedTables = useDiagramStore((s) => s.addRelatedTables);
  const refreshTables = useDiagramStore((s) => s.refreshTables);
  const removeTable = useDiagramStore((s) => s.removeTable);
  const moveTable = useDiagramStore((s) => s.moveTable);
  const selectTable = useDiagramStore((s) => s.selectTable);
  const resetLayout = useDiagramStore((s) => s.resetLayout);
  const setOptions = useDiagramStore((s) => s.setOptions);
  const saveDiagram = useDiagramStore((s) => s.saveDiagram);
  const loadSavedDiagram = useDiagramStore((s) => s.loadSavedDiagram);
  const deleteSavedDiagram = useDiagramStore((s) => s.deleteSavedDiagram);

  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === tab.connectionId),
  );
  const readOnly = session?.readOnly ?? connection?.readOnly ?? false;
  const connName = session?.connectionName ?? connection?.name ?? "Connection";
  const environment = session?.environment ?? connection?.environment ?? "dev";

  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const pushToast = useUiStore((s) => s.pushToast);

  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>(INITIAL_VIEWPORT);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [fkModalOpen, setFkModalOpen] = useState(false);
  const [fkFromTableId, setFkFromTableId] = useState("");
  const [fkFromCol, setFkFromCol] = useState("");
  const [fkToTableId, setFkToTableId] = useState("");
  const [fkToCol, setFkToCol] = useState("");
  const [fkName, setFkName] = useState("");
  const [fkOnDelete, setFkOnDelete] = useState("NO ACTION");
  const [fkOnUpdate, setFkOnUpdate] = useState("NO ACTION");
  const [fkPreviewSql, setFkPreviewSql] = useState<string>("");
  const [fkBusy, setFkBusy] = useState(false);
  const [fkError, setFkError] = useState<string | null>(null);
  const [codeExport, setCodeExport] = useState<{
    title: string;
    code: string;
    filename: string;
    ext: string;
  } | null>(null);

  const savedDiagramsForConn = useMemo(
    () => allSavedDiagrams.filter((d) => d.connectionId === tab.connectionId),
    [allSavedDiagrams, tab.connectionId],
  );

  // Initialize tab entry & load initial table if triggered via "Show Diagram".
  const initializedRef = useRef(false);
  useEffect(() => {
    ensureTab(tab.id);
    if (initializedRef.current) return;
    initializedRef.current = true;
    const existing = useDiagramStore.getState().byTab[tab.id];
    if (tab.table && (!existing || existing.tableOrder.length === 0)) {
      void addTables(tab.id, tab.sessionId, [{ schema: tab.schema ?? null, name: tab.table }]);
    }
  }, [tab.id, tab.sessionId, tab.schema, tab.table, ensureTab, addTables]);

  const options = diagramState?.options ?? {
    showTypes: true,
    showComments: true,
    showEdgeLabels: false,
    columnFilter: "all" as const,
  };
  const selectedId = diagramState?.selectedId ?? null;
  const loadingCount = diagramState ? Object.keys(diagramState.loadingIds).length : 0;

  const structuresList = useMemo<TableStructure[]>(() => {
    if (!diagramState) return [];
    return diagramState.tableOrder
      .map((id) => diagramState.structures[id])
      .filter((s): s is TableStructure => Boolean(s));
  }, [diagramState]);

  const existingIds = useMemo(
    () => new Set(diagramState?.tableOrder ?? []),
    [diagramState?.tableOrder],
  );

  const model = useMemo(
    () => buildDiagramModel(structuresList, options.columnFilter),
    [structuresList, options.columnFilter],
  );

  const autoPositions = useMemo(() => autoLayout(model), [model]);

  const positions = useMemo<Positions>(() => {
    const manual = diagramState?.manualPositions ?? {};
    const merged: Positions = { ...autoPositions };
    for (const table of model.tables) {
      if (manual[table.id]) merged[table.id] = manual[table.id];
    }
    return merged;
  }, [autoPositions, diagramState?.manualPositions, model.tables]);

  // Preserve unchanged node/edge references across drags so React.memo skips untouched items.
  const prevNodesRef = useRef<DiagramNode[]>([]);
  const prevEdgesRef = useRef<DiagramEdge[]>([]);

  const nodes = useMemo(() => {
    const next = buildNodes(model, positions, prevNodesRef.current);
    prevNodesRef.current = next;
    return next;
  }, [model, positions]);

  const edges = useMemo(() => {
    const next = buildEdges(model.relations, nodes, prevEdgesRef.current);
    prevEdgesRef.current = next;
    return next;
  }, [model.relations, nodes]);

  const highlight = useMemo(() => {
    const tables = new Set<string>();
    const columns = new Set<string>();
    if (!selectedId) return { tables, columns };
    tables.add(selectedId);
    for (const relation of model.relations) {
      if (relation.fromTableId !== selectedId && relation.toTableId !== selectedId) continue;
      tables.add(relation.fromTableId);
      tables.add(relation.toTableId);
      for (const c of relation.fromColumns) {
        columns.add(`${relation.fromTableId}.${c.toLowerCase()}`);
      }
      for (const c of relation.toColumns) {
        columns.add(`${relation.toTableId}.${c.toLowerCase()}`);
      }
    }
    return { tables, columns };
  }, [model.relations, selectedId]);

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el || nodes.length === 0) return;
    const { clientWidth, clientHeight } = el;
    const bounds = getBounds(nodes, 64);
    const width = bounds.maxX - bounds.minX;
    const height = bounds.maxY - bounds.minY;
    if (width <= 0 || height <= 0) return;

    // Cap auto-fit zoom at 1.05 so a single table doesn't stretch awkwardly huge.
    const zoom = Math.min(
      1.05,
      Math.max(ZOOM_MIN, Math.min(clientWidth / width, clientHeight / height)),
    );
    setViewport({
      zoom,
      x: (clientWidth - width * zoom) / 2 - bounds.minX * zoom,
      y: (clientHeight - height * zoom) / 2 - bounds.minY * zoom,
    });
  }, [nodes]);

  const zoomBy = useCallback((factor: number) => {
    const el = containerRef.current;
    const cx = (el?.clientWidth ?? 0) / 2;
    const cy = (el?.clientHeight ?? 0) / 2;
    setViewport((prev) => {
      const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, prev.zoom * factor));
      const ratio = zoom / prev.zoom;
      return { zoom, x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio };
    });
  }, []);

  // Fit view when first tables appear or after auto-layout reset.
  const lastFitVersionRef = useRef(-1);
  const fitVersion = diagramState?.fitVersion ?? 0;
  useEffect(() => {
    if (nodes.length === 0) return;
    if (lastFitVersionRef.current === fitVersion) return;
    lastFitVersionRef.current = fitVersion;
    const frameId = requestAnimationFrame(fitView);
    return () => cancelAnimationFrame(frameId);
  }, [fitVersion, nodes.length, fitView]);

  const handleAddTables = useCallback(
    (refs: TableRef[], dropPoint?: Point) => {
      void addTables(tab.id, tab.sessionId, refs, dropPoint ?? null);
    },
    [addTables, tab.id, tab.sessionId],
  );

  const handleAddRelated = useCallback(
    async (tableId: string, direction: "parents" | "children" | "both") => {
      const result = await addRelatedTables(tab.id, tab.sessionId, tableId, direction);
      if (result.totalRelated === 0) {
        pushToast({
          kind: "info",
          title: "No related tables found",
          detail:
            direction === "parents"
              ? "This table does not declare any outgoing foreign keys."
              : direction === "children"
                ? "No other tables reference this table via a foreign key."
                : "No foreign key relationships found for this table.",
        });
      } else if (result.added === 0) {
        pushToast({
          kind: "info",
          title: "All related tables are already in the diagram",
        });
      } else {
        pushToast({
          kind: "success",
          title: `Added ${result.added} related table${result.added === 1 ? "" : "s"}`,
        });
      }
    },
    [addRelatedTables, pushToast, tab.id, tab.sessionId],
  );

  const handleMoveTable = useCallback(
    (id: string, point: Point) => moveTable(tab.id, id, point),
    [moveTable, tab.id],
  );

  const handleSelectTable = useCallback(
    (id: string | null) => selectTable(tab.id, id),
    [selectTable, tab.id],
  );

  const handleDropTable = useCallback(
    (dropped: { schema: string | null; name: string }, worldPoint: Point) => {
      handleAddTables([dropped], worldPoint);
    },
    [handleAddTables],
  );

  const nodeActions = useMemo<NodeContextActions>(
    () => ({
      onAddRelated: (tableId, direction) => void handleAddRelated(tableId, direction),
      onRefreshTable: (tableId) => void refreshTables(tab.id, tab.sessionId, [tableId]),
      onOpenData: (tableId) => {
        const st = useDiagramStore.getState().byTab[tab.id]?.structures[tableId];
        if (!st) return;
        openTableTab({
          sessionId: tab.sessionId,
          connectionId: tab.connectionId,
          schema: st.schema ?? null,
          table: st.name,
        });
      },
      onOpenStructure: (tableId) => {
        const st = useDiagramStore.getState().byTab[tab.id]?.structures[tableId];
        if (!st) return;
        openStructureTab({
          sessionId: tab.sessionId,
          connectionId: tab.connectionId,
          schema: st.schema ?? null,
          table: st.name,
        });
      },
      onShowDdl: (tableId) => {
        const st = useDiagramStore.getState().byTab[tab.id]?.structures[tableId];
        if (!st) return;
        void api
          .getDdl(
            tab.sessionId,
            st.kind === "view" ? "view" : "table",
            st.schema ?? null,
            st.name,
          )
          .then((ddl) => {
            openQueryTab({
              sessionId: tab.sessionId,
              connectionId: tab.connectionId,
              title: `DDL: ${st.name}`,
              sql: ddl,
            });
          })
          .catch((err) => {
            pushToast({
              kind: "error",
              title: `Failed to load DDL for ${st.name}`,
              detail: errorText(err),
            });
          });
      },
      onRemoveTable: (tableId) => removeTable(tab.id, tableId),
    }),
    [
      handleAddRelated,
      refreshTables,
      openTableTab,
      openStructureTab,
      openQueryTab,
      pushToast,
      removeTable,
      tab.id,
      tab.sessionId,
      tab.connectionId,
    ],
  );

  const handleExport = useCallback(
    async (format: DiagramExportFormat) => {
      if (nodes.length === 0) return;
      const baseName = (tab.table ? `diagram-${tab.table}` : "er-diagram")
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-");

      if (format === "mermaid") {
        setCodeExport({
          title: "Mermaid ER Diagram",
          code: toMermaid(model),
          filename: `${baseName}.mmd`,
          ext: "mmd",
        });
        return;
      }
      if (format === "dbml") {
        setCodeExport({
          title: "DBML Schema",
          code: toDbml(model),
          filename: `${baseName}.dbml`,
          ext: "dbml",
        });
        return;
      }

      const svgEl = svgRef.current;
      if (!svgEl) return;
      const svg = toStandaloneSvg(svgEl, nodes);

      if (format === "svg") {
        const saved = await saveExportedContent(
          svg,
          `${baseName}.svg`,
          "svg",
          "image/svg+xml;charset=utf-8",
          false,
        );
        if (saved) pushToast({ kind: "success", title: "Exported SVG diagram" });
        return;
      }

      if (format === "png") {
        const bg = isDark ? "#0b0f17" : "#ffffff";
        const pngBase64 = await svgToPngBase64(svg, bg, 2);
        if (!pngBase64) {
          pushToast({ kind: "error", title: "Failed to render PNG image" });
          return;
        }
        const saved = await saveExportedContent(
          pngBase64,
          `${baseName}.png`,
          "png",
          "image/png",
          true,
        );
        if (saved) pushToast({ kind: "success", title: "Exported PNG diagram" });
      }
    },
    [nodes, model, tab.table, isDark, pushToast],
  );

  const handleOpenAddFk = () => {
    if (structuresList.length < 2) return;
    const fromStruct =
      (selectedId && diagramState?.structures[selectedId]) || structuresList[0];
    const toStruct =
      structuresList.find((s) => s !== fromStruct) ?? structuresList[1];
    const fromId = diagramState?.tableOrder.find((id) => diagramState.structures[id] === fromStruct) ?? "";
    const toId = diagramState?.tableOrder.find((id) => diagramState.structures[id] === toStruct) ?? "";
    const defaultFromCol = fromStruct.columns[0]?.name ?? "";
    const defaultToCol =
      toStruct.primaryKey?.columns[0] ?? toStruct.columns[0]?.name ?? "";
    setFkFromTableId(fromId);
    setFkFromCol(defaultFromCol);
    setFkToTableId(toId);
    setFkToCol(defaultToCol);
    setFkName(`fk_${fromStruct.name}_${defaultFromCol}`);
    setFkOnDelete("NO ACTION");
    setFkOnUpdate("NO ACTION");
    setFkPreviewSql("");
    setFkError(null);
    setFkModalOpen(true);
  };

  const fkFromStruct = fkFromTableId ? diagramState?.structures[fkFromTableId] : undefined;
  const fkToStruct = fkToTableId ? diagramState?.structures[fkToTableId] : undefined;

  const buildFkPreview = async () => {
    if (!fkFromStruct || !fkToStruct || !fkFromCol || !fkToCol) return null;
    setFkError(null);
    try {
      const statements = await api.previewAlterTable(tab.sessionId, {
        schema: fkFromStruct.schema ?? null,
        table: fkFromStruct.name,
        operations: [
          {
            op: "addForeignKey",
            fk: {
              name: fkName.trim() || `fk_${fkFromStruct.name}_${fkFromCol}`,
              columns: [fkFromCol],
              refSchema: fkToStruct.schema ?? null,
              refTable: fkToStruct.name,
              refColumns: [fkToCol],
              onDelete: fkOnDelete === "NO ACTION" ? null : fkOnDelete,
              onUpdate: fkOnUpdate === "NO ACTION" ? null : fkOnUpdate,
            },
          },
        ],
      });
      setFkPreviewSql(statements.join(";\n"));
      return statements;
    } catch (err) {
      setFkError(errorText(err));
      return null;
    }
  };

  const handleApplyAddFk = async () => {
    setFkBusy(true);
    try {
      const stmts = await buildFkPreview();
      if (!stmts || stmts.length === 0) return;
      await api.applyDdlStatements(tab.sessionId, stmts);
      useAuditStore.getState().record({
        connectionName: connName,
        environment,
        action: "DDL",
        summary: `Added FK ${fkName || "fk"} on ${fkFromStruct?.name}.${fkFromCol} → ${fkToStruct?.name}.${fkToCol}`,
        sqlPreview: stmts.join(";\n"),
        status: "success",
      });
      setFkModalOpen(false);
      await refreshTables(tab.id, tab.sessionId, [fkFromTableId, fkToTableId]);
      pushToast({
        kind: "success",
        title: "Foreign key created",
        detail: `${fkFromStruct?.name}.${fkFromCol} → ${fkToStruct?.name}.${fkToCol}`,
      });
    } catch (err) {
      setFkError(errorText(err));
    } finally {
      setFkBusy(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const isEditableTarget =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable);
    if (isEditableTarget) return;
    if (target && containerRef.current && !containerRef.current.contains(target)) return;

    if (e.key === "Escape" && selectedId) {
      e.preventDefault();
      selectTable(tab.id, null);
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
      e.preventDefault();
      removeTable(tab.id, selectedId);
    }
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="relative h-full w-full overflow-hidden bg-background focus:outline-none"
    >
      <DiagramToolbar
        tableCount={nodes.length}
        relationCount={edges.length}
        loading={loadingCount > 0}
        hasSelection={Boolean(selectedId)}
        zoom={viewport.zoom}
        readOnly={readOnly}
        savedDiagrams={savedDiagramsForConn}
        options={options}
        onAddTables={() => setPickerOpen(true)}
        onAddRelated={(dir) => {
          if (selectedId) void handleAddRelated(selectedId, dir);
        }}
        onAddForeignKey={handleOpenAddFk}
        onSaveDiagram={() => {
          setSaveName(tab.table ? `${tab.table} Diagram` : "ER Diagram");
          setSaveModalOpen(true);
        }}
        onLoadDiagram={(savedId) => {
          void loadSavedDiagram(tab.id, tab.sessionId, savedId).then(() => {
            pushToast({ kind: "success", title: "Loaded saved diagram" });
          });
        }}
        onDeleteSavedDiagram={(savedId) => {
          deleteSavedDiagram(savedId);
          pushToast({ kind: "info", title: "Deleted saved diagram" });
        }}
        onRefresh={() => void refreshTables(tab.id, tab.sessionId)}
        onZoomIn={() => zoomBy(1.2)}
        onZoomOut={() => zoomBy(1 / 1.2)}
        onFit={fitView}
        onResetLayout={() => resetLayout(tab.id)}
        onOptionsChange={(partial) => setOptions(tab.id, partial)}
        onExport={(fmt) => void handleExport(fmt)}
      />

      <DiagramCanvas
        sessionId={tab.sessionId}
        nodes={nodes}
        edges={edges}
        viewport={viewport}
        onViewportChange={setViewport}
        selectedId={selectedId}
        onSelect={handleSelectTable}
        onMoveTable={handleMoveTable}
        onDropTable={handleDropTable}
        positions={positions}
        highlight={highlight}
        showTypes={options.showTypes}
        showComments={options.showComments}
        showEdgeLabels={options.showEdgeLabels}
        nodeActions={nodeActions}
        svgRef={svgRef}
      />

      {/* Empty / initial loading overlay */}
      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface/95 p-6 text-center shadow-lg backdrop-blur-sm">
            {loadingCount > 0 ? (
              <>
                <Loader2 className="h-7 w-7 animate-spin text-primary" />
                <p className="text-xs text-muted">Loading table metadata...</p>
              </>
            ) : (
              <>
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Network className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-foreground">Empty ER Diagram</h3>
                  <p className="text-xs text-muted">
                    Add tables using the picker below, or drag and drop tables straight from the
                    Explorer sidebar.
                  </p>
                </div>
                <Button variant="primary" size="sm" onClick={() => setPickerOpen(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  Add Tables
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Subtle crow's-foot legend in bottom-left when diagram has tables */}
      {nodes.length > 0 && (
        <div className="pointer-events-none absolute bottom-3 left-3 hidden items-center gap-3 rounded-md border border-border/80 bg-surface/90 px-2.5 py-1 text-[10.5px] text-muted shadow-xs backdrop-blur-sm sm:flex">
          <span>Click table to highlight</span>
          <span>·</span>
          <span>Hover column for details & comments</span>
          <span>·</span>
          <span>Right-click table for related tables</span>
        </div>
      )}

      <AddTablesModal
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        sessionId={tab.sessionId}
        connectionId={tab.connectionId}
        existingIds={existingIds}
        onConfirm={(refs) => handleAddTables(refs)}
      />

      {/* Save Diagram Modal */}
      <ModalDialog
        open={saveModalOpen}
        onOpenChange={setSaveModalOpen}
        title="Save ER Diagram"
        description="Saves the selected tables, custom positions, and display options for this connection."
        className="max-w-sm"
      >
        <div className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">Diagram Name</label>
            <Input
              autoFocus
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && saveName.trim()) {
                  saveDiagram(tab.id, tab.connectionId, saveName);
                  setSaveModalOpen(false);
                  pushToast({ kind: "success", title: `Saved diagram "${saveName.trim()}"` });
                }
              }}
              placeholder="e.g. Core Billing Schema"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setSaveModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!saveName.trim()}
              onClick={() => {
                saveDiagram(tab.id, tab.connectionId, saveName);
                setSaveModalOpen(false);
                pushToast({ kind: "success", title: `Saved diagram "${saveName.trim()}"` });
              }}
            >
              <Save className="h-3.5 w-3.5" />
              Save Diagram
            </Button>
          </div>
        </div>
      </ModalDialog>

      {/* Visual Add Foreign Key Modal */}
      <ModalDialog
        open={fkModalOpen}
        onOpenChange={setFkModalOpen}
        title="Add Foreign Key Relationship"
        description="Create a foreign key constraint between two tables on this diagram."
        className="max-w-lg"
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">
                Child Table (Source)
              </label>
              <Select
                value={fkFromTableId}
                onValueChange={(id) => {
                  setFkFromTableId(id);
                  const st = diagramState?.structures[id];
                  const col = st?.columns[0]?.name ?? "";
                  setFkFromCol(col);
                  if (st) setFkName(`fk_${st.name}_${col}`);
                  setFkPreviewSql("");
                }}
                options={(diagramState?.tableOrder ?? []).map((id) => {
                  const st = diagramState?.structures[id];
                  return { value: id, label: st ? (st.schema ? `${st.schema}.${st.name}` : st.name) : id };
                })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Child Column</label>
              <Select
                value={fkFromCol}
                onValueChange={(col) => {
                  setFkFromCol(col);
                  if (fkFromStruct) setFkName(`fk_${fkFromStruct.name}_${col}`);
                  setFkPreviewSql("");
                }}
                options={(fkFromStruct?.columns ?? []).map((c) => ({
                  value: c.name,
                  label: `${c.name} (${c.dataType})`,
                }))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">
                Parent Table (Referenced)
              </label>
              <Select
                value={fkToTableId}
                onValueChange={(id) => {
                  setFkToTableId(id);
                  const st = diagramState?.structures[id];
                  setFkToCol(st?.primaryKey?.columns[0] ?? st?.columns[0]?.name ?? "");
                  setFkPreviewSql("");
                }}
                options={(diagramState?.tableOrder ?? []).map((id) => {
                  const st = diagramState?.structures[id];
                  return { value: id, label: st ? (st.schema ? `${st.schema}.${st.name}` : st.name) : id };
                })}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Parent Column</label>
              <Select
                value={fkToCol}
                onValueChange={(col) => {
                  setFkToCol(col);
                  setFkPreviewSql("");
                }}
                options={(fkToStruct?.columns ?? []).map((c) => ({
                  value: c.name,
                  label: `${c.name} (${c.dataType})`,
                }))}
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Constraint Name</label>
              <Input value={fkName} onChange={(e) => setFkName(e.target.value)} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">ON DELETE</label>
              <Select
                value={fkOnDelete}
                onValueChange={setFkOnDelete}
                options={["NO ACTION", "CASCADE", "SET NULL", "RESTRICT"].map((v) => ({
                  value: v,
                  label: v,
                }))}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">ON UPDATE</label>
              <Select
                value={fkOnUpdate}
                onValueChange={setFkOnUpdate}
                options={["NO ACTION", "CASCADE", "SET NULL", "RESTRICT"].map((v) => ({
                  value: v,
                  label: v,
                }))}
              />
            </div>
          </div>

          {fkPreviewSql && (
            <pre className="max-h-32 overflow-auto rounded border border-border bg-surface p-2 text-[11px] text-foreground">
              {fkPreviewSql}
            </pre>
          )}
          {fkError && (
            <div className="rounded border border-danger/40 bg-danger/10 p-2 text-danger">
              {fkError}
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <Button variant="outline" size="xs" onClick={() => void buildFkPreview()}>
              Preview SQL
            </Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setFkModalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={fkBusy || !fkFromCol || !fkToCol}
                onClick={() => void handleApplyAddFk()}
              >
                {fkBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
                Create Foreign Key
              </Button>
            </div>
          </div>
        </div>
      </ModalDialog>

      {codeExport && (
        <CodeExportModal
          open={Boolean(codeExport)}
          onOpenChange={(open) => {
            if (!open) setCodeExport(null);
          }}
          title={codeExport.title}
          code={codeExport.code}
          filename={codeExport.filename}
          onSaveFile={(code, filename) => {
            void saveExportedContent(code, filename, codeExport.ext, "text/plain;charset=utf-8").then(
              (saved) => {
                if (saved) pushToast({ kind: "success", title: `Saved ${filename}` });
              },
            );
          }}
        />
      )}
    </div>
  );
}
