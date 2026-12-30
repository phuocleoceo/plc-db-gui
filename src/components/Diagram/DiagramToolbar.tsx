import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  Code2,
  Download,
  GitFork,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Maximize2,
  MessageSquareText,
  Plus,
  RefreshCw,
  Tag,
  Type,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { ColumnFilterMode } from "../../diagram/types";
import type { DiagramDisplayOptions } from "../../stores/useDiagramStore";
import { Button, Select } from "../ui/primitives";

export type DiagramExportFormat = "svg" | "png" | "mermaid" | "dbml";

export interface DiagramToolbarProps {
  tableCount: number;
  relationCount: number;
  loading: boolean;
  hasSelection: boolean;
  zoom: number;
  options: DiagramDisplayOptions;
  onAddTables: () => void;
  onAddRelated: (direction: "parents" | "children" | "both") => void;
  onRefresh: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  onResetLayout: () => void;
  onOptionsChange: (partial: Partial<DiagramDisplayOptions>) => void;
  onExport: (format: DiagramExportFormat) => void;
}

const COLUMN_FILTER_OPTIONS: { value: ColumnFilterMode; label: string }[] = [
  { value: "all", label: "All columns" },
  { value: "keys", label: "Keys only" },
  { value: "primaryKey", label: "PK only" },
];

export function DiagramToolbar({
  tableCount,
  relationCount,
  loading,
  hasSelection,
  zoom,
  options,
  onAddTables,
  onAddRelated,
  onRefresh,
  onZoomIn,
  onZoomOut,
  onFit,
  onResetLayout,
  onOptionsChange,
  onExport,
}: DiagramToolbarProps) {
  const menuItemClass =
    "flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs text-foreground outline-none hover:bg-surface-muted focus:bg-surface-muted";

  return (
    <div className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-center justify-between gap-2">
      {/* Left group: table actions & summary */}
      <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-surface/95 p-1 shadow-sm backdrop-blur-sm">
        <Button variant="primary" size="xs" onClick={onAddTables} title="Add tables to diagram">
          <Plus className="h-3.5 w-3.5" />
          Add Tables
        </Button>

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button
              variant="outline"
              size="xs"
              disabled={!hasSelection || loading}
              title={
                hasSelection
                  ? "Add tables linked by foreign keys to the selected table"
                  : "Select a table first to add its related tables"
              }
            >
              <GitFork className="h-3.5 w-3.5 text-primary" />
              Add Related
              <ChevronDown className="h-3 w-3 text-muted" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="start"
              sideOffset={4}
              className="z-50 min-w-48 rounded-md border border-border bg-surface p-1 shadow-lg"
            >
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => onAddRelated("both")}
              >
                <GitFork className="h-3.5 w-3.5 text-primary" />
                All Related (Parents & Children)
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => onAddRelated("parents")}
              >
                <ArrowUpRight className="h-3.5 w-3.5 text-muted" />
                Referenced Tables (Parents)
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className={menuItemClass}
                onSelect={() => onAddRelated("children")}
              >
                <ArrowDownRight className="h-3.5 w-3.5 text-muted" />
                Referencing Tables (Children)
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <Button
          variant="ghost"
          size="xs"
          disabled={tableCount === 0 || loading}
          onClick={onRefresh}
          title="Refresh table structures from database"
          aria-label="Refresh table structures"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-primary" : ""}`} />
        </Button>

        <div className="mx-0.5 h-4 w-px bg-border" />

        <div className="flex items-center gap-1.5 px-1.5 text-[11px] text-muted select-none">
          {loading && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
          <span>
            {tableCount} table{tableCount === 1 ? "" : "s"}
          </span>
          <span>·</span>
          <span>
            {relationCount} relation{relationCount === 1 ? "" : "s"}
          </span>
        </div>
      </div>

      {/* Right group: viewport, display toggles & export */}
      <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-surface/95 p-1 shadow-sm backdrop-blur-sm">
        <Button
          variant="ghost"
          size="xs"
          onClick={onZoomOut}
          title="Zoom out"
          aria-label="Zoom out"
          className="w-6 px-0"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </Button>
        <span className="w-10 text-center font-mono text-[11px] text-muted tabular-nums select-none">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={onZoomIn}
          title="Zoom in"
          aria-label="Zoom in"
          className="w-6 px-0"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={tableCount === 0}
          onClick={onFit}
          title="Fit diagram to view"
          aria-label="Fit diagram to view"
          className="w-6 px-0"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={tableCount === 0}
          onClick={onResetLayout}
          title="Auto-arrange all tables"
          aria-label="Auto-arrange all tables"
          className="w-6 px-0"
        >
          <LayoutGrid className="h-3.5 w-3.5" />
        </Button>

        <div className="mx-0.5 h-4 w-px bg-border" />

        <Select
          size="xs"
          aria-label="Filter columns"
          value={options.columnFilter}
          onValueChange={(v) => onOptionsChange({ columnFilter: v as ColumnFilterMode })}
          options={COLUMN_FILTER_OPTIONS}
          className="w-28"
        />

        <Button
          variant={options.showTypes ? "primary" : "ghost"}
          size="xs"
          onClick={() => onOptionsChange({ showTypes: !options.showTypes })}
          title="Toggle column data types"
          aria-label="Toggle column data types"
          aria-pressed={options.showTypes}
          className="w-6 px-0"
        >
          <Type className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant={options.showComments ? "primary" : "ghost"}
          size="xs"
          onClick={() => onOptionsChange({ showComments: !options.showComments })}
          title="Toggle comments in hover tooltips"
          aria-label="Toggle comments in hover tooltips"
          aria-pressed={options.showComments}
          className="w-6 px-0"
        >
          <MessageSquareText className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant={options.showEdgeLabels ? "primary" : "ghost"}
          size="xs"
          onClick={() => onOptionsChange({ showEdgeLabels: !options.showEdgeLabels })}
          title="Toggle foreign key constraint labels"
          aria-label="Toggle foreign key constraint labels"
          aria-pressed={options.showEdgeLabels}
          className="w-6 px-0"
        >
          <Tag className="h-3.5 w-3.5" />
        </Button>

        <div className="mx-0.5 h-4 w-px bg-border" />

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button
              variant="outline"
              size="xs"
              disabled={tableCount === 0}
              title="Export diagram"
            >
              <Download className="h-3.5 w-3.5" />
              Export
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              className="z-50 min-w-44 rounded-md border border-border bg-surface p-1 shadow-lg"
            >
              <DropdownMenu.Item className={menuItemClass} onSelect={() => onExport("svg")}>
                <ImageIcon className="h-3.5 w-3.5 text-muted" />
                Export as SVG
              </DropdownMenu.Item>
              <DropdownMenu.Item className={menuItemClass} onSelect={() => onExport("png")}>
                <ImageIcon className="h-3.5 w-3.5 text-muted" />
                Export as PNG (2x)
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="my-1 h-px bg-border" />
              <DropdownMenu.Item className={menuItemClass} onSelect={() => onExport("mermaid")}>
                <Code2 className="h-3.5 w-3.5 text-muted" />
                Mermaid (erDiagram)
              </DropdownMenu.Item>
              <DropdownMenu.Item className={menuItemClass} onSelect={() => onExport("dbml")}>
                <Code2 className="h-3.5 w-3.5 text-muted" />
                DBML (dbdiagram.io)
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );
}
