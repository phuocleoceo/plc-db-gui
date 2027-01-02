/**
 * Interactive SVG ER canvas: pan, cursor-centered zoom, table drag,
 * Explorer drag-and-drop, and per-table context menu.
 * Core rendering & pointer pipeline adapted from plc-sql-visualizer.
 */

import {
  ArrowDownRight,
  ArrowUpRight,
  FileCode2,
  GitFork,
  RefreshCw,
  Table2,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EXPORT_SKIP } from "../../diagram/export";
import type { DiagramEdge, DiagramNode, Point, Positions, Viewport } from "../../diagram/types";
import { DIAGRAM_TABLE_MIME, parseDraggedTable } from "./dragData";
import { DiagramTooltip } from "./DiagramTooltip";
import { RelationEdge } from "./RelationEdge";
import { TableNode } from "./TableNode";

export const ZOOM_MIN = 0.15;
export const ZOOM_MAX = 3;

export interface NodeContextActions {
  onAddRelated: (tableId: string, direction: "parents" | "children" | "both") => void;
  onRefreshTable: (tableId: string) => void;
  onOpenData: (tableId: string) => void;
  onOpenStructure: (tableId: string) => void;
  onShowDdl: (tableId: string) => void;
  onRemoveTable: (tableId: string) => void;
}

export interface DiagramCanvasProps {
  sessionId: string;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  viewport: Viewport;
  onViewportChange: (next: Viewport | ((prev: Viewport) => Viewport)) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onMoveTable: (id: string, point: Point) => void;
  onDropTable: (table: { schema: string | null; name: string }, worldPoint: Point) => void;
  positions: Positions;
  highlight: { tables: Set<string>; columns: Set<string> };
  showTypes: boolean;
  showComments: boolean;
  showEdgeLabels: boolean;
  nodeActions: NodeContextActions;
  svgRef?: React.Ref<SVGSVGElement>;
}

type DragState =
  | { kind: "none" }
  | { kind: "pan"; startClient: Point; startViewport: Point }
  | { kind: "node"; id: string; grabOffset: Point };

interface NodeMenuState {
  tableId: string;
  x: number;
  y: number;
}

export function DiagramCanvas({
  sessionId,
  nodes,
  edges,
  viewport,
  onViewportChange,
  selectedId,
  onSelect,
  onMoveTable,
  onDropTable,
  positions,
  highlight,
  showTypes,
  showComments,
  showEdgeLabels,
  nodeActions,
  svgRef,
}: DiagramCanvasProps) {
  const containerRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragState>({ kind: "none" });
  const [dragging, setDragging] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [nodeMenu, setNodeMenu] = useState<NodeMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);

  // Read live viewport/positions via ref so handlers stay referentially stable for React.memo.
  const latest = useRef({ viewport, positions });
  latest.current = { viewport, positions };

  const toWorld = useCallback((clientX: number, clientY: number): Point => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const { viewport: current } = latest.current;
    return {
      x: (clientX - rect.left - current.x) / current.zoom,
      y: (clientY - rect.top - current.y) / current.zoom,
    };
  }, []);

  const handleNodePointerDown = useCallback(
    (event: React.PointerEvent, id: string) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      setNodeMenu(null);
      onSelect(id);
      const world = toWorld(event.clientX, event.clientY);
      const current = latest.current.positions[id] ?? { x: 0, y: 0 };
      dragRef.current = {
        kind: "node",
        id,
        grabOffset: { x: world.x - current.x, y: world.y - current.y },
      };
      setDragging(true);
      containerRef.current?.setPointerCapture(event.pointerId);
    },
    [onSelect, toWorld],
  );

  const handleNodeContextMenu = useCallback(
    (event: React.MouseEvent, id: string) => {
      event.preventDefault();
      event.stopPropagation();
      onSelect(id);
      setNodeMenu({ tableId: id, x: event.clientX, y: event.clientY });
    },
    [onSelect],
  );

  const handleBackgroundPointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (event.button !== 0 && event.button !== 1) return;
      setNodeMenu(null);
      onSelect(null);
      const { viewport: current } = latest.current;
      dragRef.current = {
        kind: "pan",
        startClient: { x: event.clientX, y: event.clientY },
        startViewport: { x: current.x, y: current.y },
      };
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [onSelect],
  );

  const pending = useRef<Point | null>(null);
  const frame = useRef<number | null>(null);

  const applyMove = useCallback(() => {
    frame.current = null;
    const point = pending.current;
    const drag = dragRef.current;
    if (!point || drag.kind === "none") return;

    if (drag.kind === "pan") {
      onViewportChange((prev) => ({
        ...prev,
        x: drag.startViewport.x + (point.x - drag.startClient.x),
        y: drag.startViewport.y + (point.y - drag.startClient.y),
      }));
      return;
    }

    const world = toWorld(point.x, point.y);
    onMoveTable(drag.id, {
      x: Math.round(world.x - drag.grabOffset.x),
      y: Math.round(world.y - drag.grabOffset.y),
    });
  }, [onMoveTable, onViewportChange, toWorld]);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (dragRef.current.kind === "none") return;
      pending.current = { x: event.clientX, y: event.clientY };
      if (frame.current === null) frame.current = requestAnimationFrame(applyMove);
    },
    [applyMove],
  );

  const endDrag = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (frame.current !== null) {
        cancelAnimationFrame(frame.current);
        applyMove();
      }
      pending.current = null;
      dragRef.current = { kind: "none" };
      setDragging(false);
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    },
    [applyMove],
  );

  useEffect(() => {
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, []);

  // Cursor-centered zoom. Stops propagation so macOS trackpad pinch (`ctrlKey: true`)
  // zooms the diagram rather than triggering AppShell's global UI zoom listener.
  useEffect(() => {
    const svg = containerRef.current;
    if (!svg) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = svg.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;

      onViewportChange((prev) => {
        const factor = Math.exp(-event.deltaY * 0.0015);
        const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, prev.zoom * factor));
        const ratio = zoom / prev.zoom;
        return { zoom, x: px - (px - prev.x) * ratio, y: py - (py - prev.y) * ratio };
      });
    };

    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [onViewportChange]);

  // Dismiss node context menu on outside click / Escape / resize.
  useEffect(() => {
    if (!nodeMenu) return;
    const close = () => setNodeMenu(null);
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
    };
  }, [nodeMenu]);

  useLayoutEffect(() => {
    if (!nodeMenu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const pad = 8;
    const width = el?.offsetWidth ?? 220;
    const height = el?.offsetHeight ?? 260;
    setMenuPos({
      left: Math.min(Math.max(pad, nodeMenu.x), Math.max(pad, window.innerWidth - width - pad)),
      top: Math.min(Math.max(pad, nodeMenu.y), Math.max(pad, window.innerHeight - height - pad)),
    });
  }, [nodeMenu]);

  // Stable forwarded ref setter.
  const svgRefProp = useRef(svgRef);
  svgRefProp.current = svgRef;
  const setRefs = useCallback((element: SVGSVGElement | null) => {
    containerRef.current = element;
    const forwarded = svgRefProp.current;
    if (typeof forwarded === "function") forwarded(element);
    else if (forwarded) (forwarded as React.RefObject<SVGSVGElement | null>).current = element;
  }, []);

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(DIAGRAM_TABLE_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    setDragOver(false);
    const raw = event.dataTransfer.getData(DIAGRAM_TABLE_MIME);
    const payload = parseDraggedTable(raw);
    if (!payload) return;
    event.preventDefault();
    if (payload.sessionId !== sessionId) return;
    const worldPoint = toWorld(event.clientX, event.clientY);
    onDropTable({ schema: payload.schema, name: payload.name }, worldPoint);
  };

  const menuItemClass =
    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-surface-muted";

  const uniqueGridId = useId();
  const gridPatternId = `diagram-grid-${uniqueGridId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <svg
        ref={setRefs}
        className={`h-full w-full touch-none select-none ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
        onPointerDown={handleBackgroundPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onContextMenu={(e) => e.preventDefault()}
      >
        <defs>
          <pattern
            id={gridPatternId}
            width={24}
            height={24}
            patternUnits="userSpaceOnUse"
            patternTransform={`translate(${viewport.x}, ${viewport.y}) scale(${viewport.zoom})`}
          >
            <circle cx={1} cy={1} r={1} fill="var(--diagram-grid)" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${gridPatternId})`} {...{ [EXPORT_SKIP]: "" }} />

        <g
          data-diagram-root=""
          transform={`translate(${viewport.x}, ${viewport.y}) scale(${viewport.zoom})`}
        >
          <g>
            {edges.map((edge) => (
              <RelationEdge
                key={edge.id}
                edge={edge}
                highlighted={
                  Boolean(selectedId) &&
                  (edge.relation.fromTableId === selectedId ||
                    edge.relation.toTableId === selectedId)
                }
                dimmed={
                  Boolean(selectedId) &&
                  edge.relation.fromTableId !== selectedId &&
                  edge.relation.toTableId !== selectedId
                }
                showLabels={showEdgeLabels}
              />
            ))}
          </g>

          <g>
            {nodes.map((node) => (
              <TableNode
                key={node.id}
                node={node}
                selected={node.id === selectedId}
                dimmed={Boolean(selectedId) && !highlight.tables.has(node.id)}
                highlightedColumns={highlight.columns}
                showTypes={showTypes}
                showComments={showComments}
                onPointerDown={handleNodePointerDown}
                onContextMenu={handleNodeContextMenu}
                onHeaderDoubleClick={nodeActions.onOpenData}
              />
            ))}
          </g>
        </g>
      </svg>

      {dragOver && (
        <div className="pointer-events-none absolute inset-2 flex items-end justify-center rounded-lg border-2 border-dashed border-primary/70 bg-primary/5 pb-6">
          <span className="rounded-md bg-surface/95 px-3 py-1.5 text-xs font-medium text-primary shadow-md border border-primary/30">
            Drop table here to add to diagram
          </span>
        </div>
      )}

      <DiagramTooltip containerRef={containerRef} disabled={dragging || Boolean(nodeMenu)} />

      {nodeMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{
              left: `${menuPos?.left ?? nodeMenu.x}px`,
              top: `${menuPos?.top ?? nodeMenu.y}px`,
            }}
            className="fixed z-50 min-w-[216px] rounded-lg border border-border bg-surface p-1 text-foreground shadow-xl select-none"
          >
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onAddRelated(nodeMenu.tableId, "both");
                setNodeMenu(null);
              }}
            >
              <GitFork className="h-3.5 w-3.5 text-primary" />
              Add All Related Tables
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onAddRelated(nodeMenu.tableId, "parents");
                setNodeMenu(null);
              }}
            >
              <ArrowUpRight className="h-3.5 w-3.5 text-muted" />
              Add Referenced (Parents)
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onAddRelated(nodeMenu.tableId, "children");
                setNodeMenu(null);
              }}
            >
              <ArrowDownRight className="h-3.5 w-3.5 text-muted" />
              Add Referencing (Children)
            </button>

            <div className="my-1 border-t border-border" />

            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onOpenData(nodeMenu.tableId);
                setNodeMenu(null);
              }}
            >
              <Table2 className="h-3.5 w-3.5 text-muted" />
              Open Table Data
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onOpenStructure(nodeMenu.tableId);
                setNodeMenu(null);
              }}
            >
              <Wrench className="h-3.5 w-3.5 text-muted" />
              View / Edit Structure
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onShowDdl(nodeMenu.tableId);
                setNodeMenu(null);
              }}
            >
              <FileCode2 className="h-3.5 w-3.5 text-muted" />
              Show DDL
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                nodeActions.onRefreshTable(nodeMenu.tableId);
                setNodeMenu(null);
              }}
            >
              <RefreshCw className="h-3.5 w-3.5 text-muted" />
              Refresh Table
            </button>

            <div className="my-1 border-t border-border" />

            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger/10"
              onClick={() => {
                nodeActions.onRemoveTable(nodeMenu.tableId);
                setNodeMenu(null);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              Remove from Diagram
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
