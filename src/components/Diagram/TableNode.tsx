import { memo } from "react";
import { EXPORT_SKIP } from "../../diagram/export";
import {
  FOOTER_HEIGHT,
  HEADER_HEIGHT,
  PADDING_X,
  ROW_HEIGHT,
  tableLabel,
} from "../../diagram/layout";
import type { DiagramColumn, DiagramNode } from "../../diagram/types";

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function keyBadge(column: DiagramColumn): { text: string; color: string } | null {
  if (column.primaryKey && column.foreignKey) {
    return { text: "PF", color: "var(--diagram-pk)" };
  }
  if (column.primaryKey) {
    return { text: "PK", color: "var(--diagram-pk)" };
  }
  if (column.foreignKey) {
    return { text: "FK", color: "var(--diagram-fk)" };
  }
  if (column.unique) {
    return { text: "UK", color: "var(--diagram-uk)" };
  }
  return null;
}

function formatFkTargetsTip(column: DiagramColumn): string | undefined {
  if (column.fkTargets.length === 0) return undefined;
  return column.fkTargets
    .map((t) => {
      const targetTable = t.refSchema ? `${t.refSchema}.${t.refTable}` : t.refTable;
      const target = t.refColumn ? `${targetTable}.${t.refColumn}` : targetTable;
      const actions = [
        t.onDelete ? `ON DELETE ${t.onDelete}` : null,
        t.onUpdate ? `ON UPDATE ${t.onUpdate}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return actions ? `${target} (${actions})` : target;
    })
    .join("\n");
}

export interface TableNodeProps {
  node: DiagramNode;
  selected: boolean;
  dimmed: boolean;
  highlightedColumns: Set<string>;
  showTypes: boolean;
  showComments: boolean;
  onPointerDown: (event: React.PointerEvent, id: string) => void;
  onContextMenu: (event: React.MouseEvent, id: string) => void;
  onHeaderDoubleClick?: (id: string) => void;
}

export const TableNode = memo(function TableNode({
  node,
  selected,
  dimmed,
  highlightedColumns,
  showTypes,
  showComments,
  onPointerDown,
  onContextMenu,
  onHeaderDoubleClick,
}: TableNodeProps) {
  const { table, width, height } = node;
  const label = tableLabel(table);
  const nameChars = Math.floor((width - PADDING_X * 2 - 20) / 7.25);

  return (
    <g
      transform={`translate(${node.x}, ${node.y})`}
      onPointerDown={(e) => onPointerDown(e, node.id)}
      onContextMenu={(e) => onContextMenu(e, node.id)}
      className="cursor-grab active:cursor-grabbing"
      style={{ opacity: dimmed ? 0.25 : 1, transition: "opacity 120ms" }}
      data-table={node.id}
    >
      {/* Card body */}
      <rect
        width={width}
        height={height}
        rx={8}
        fill="var(--diagram-node-bg)"
        stroke={selected ? "var(--primary)" : "var(--diagram-node-border)"}
        strokeWidth={selected ? 2 : 1}
      />

      {/* Header bar */}
      <g
        onDoubleClick={(e) => {
          e.stopPropagation();
          onHeaderDoubleClick?.(node.id);
        }}
        data-tip-kind="table"
        data-tip-name={label}
        data-tip-table-kind={table.kind}
        data-tip-columns={table.columns.length}
        data-tip-fks={table.foreignKeyCount}
        data-tip-comment={(showComments && table.comment) || undefined}
      >
        <path
          d={`M 0 8 A 8 8 0 0 1 8 0 L ${width - 8} 0 A 8 8 0 0 1 ${width} 8 L ${width} ${HEADER_HEIGHT} L 0 ${HEADER_HEIGHT} Z`}
          fill={selected ? "var(--primary)" : "var(--diagram-node-header)"}
        />
        <line
          x1={0}
          y1={HEADER_HEIGHT}
          x2={width}
          y2={HEADER_HEIGHT}
          stroke={selected ? "var(--primary)" : "var(--diagram-node-border)"}
          strokeWidth={1}
        />
        <text
          x={PADDING_X}
          y={HEADER_HEIGHT / 2}
          dominantBaseline="central"
          fill={selected ? "var(--primary-fg)" : "var(--fg)"}
          fontSize={12.5}
          fontWeight={600}
        >
          {truncate(label, Math.max(6, nameChars))}
        </text>
      </g>

      {/* Column rows */}
      {table.visibleColumns.map((column, i) => {
        const y = HEADER_HEIGHT + i * ROW_HEIGHT;
        const badge = keyBadge(column);
        const highlighted = highlightedColumns.has(`${node.id}.${column.name.toLowerCase()}`);
        const typeChars = Math.floor(width / 3 / 7.25);
        const availableName =
          Math.floor((width - PADDING_X * 2 - (badge ? 34 : 0)) / 7.25) -
          (showTypes ? typeChars : 0);

        const badgesList = [
          column.primaryKey && "PK",
          column.foreignKey && "FK",
          column.unique && !column.primaryKey && "UK",
        ]
          .filter(Boolean)
          .join(",");

        return (
          <g
            key={`${column.name}-${i}`}
            transform={`translate(0, ${y})`}
            data-tip-kind="column"
            data-tip-name={column.name}
            data-tip-type={column.type}
            data-tip-badges={badgesList || undefined}
            data-tip-not-null={column.notNull ? "1" : "0"}
            data-tip-auto={column.autoIncrement ? "1" : "0"}
            data-tip-default={column.defaultValue ?? undefined}
            data-tip-fk-targets={formatFkTargetsTip(column)}
            data-tip-comment={(showComments && column.comment) || undefined}
          >
            {/* Full-row hover hit target (skipped when exporting SVG) */}
            <rect
              x={1}
              width={width - 2}
              height={ROW_HEIGHT}
              fill="transparent"
              {...{ [EXPORT_SKIP]: "" }}
            />
            {(i % 2 === 1 || highlighted) && (
              <rect
                x={1}
                width={width - 2}
                height={ROW_HEIGHT}
                fill={highlighted ? "var(--diagram-highlight-row)" : "var(--diagram-row-alt)"}
              />
            )}

            {badge && (
              <text
                x={PADDING_X}
                y={ROW_HEIGHT / 2}
                dominantBaseline="central"
                fill={badge.color}
                fontSize={10}
                fontWeight={700}
                fontFamily="var(--font-sans)"
              >
                {badge.text}
              </text>
            )}

            <text
              x={PADDING_X + (badge ? 26 : 0)}
              y={ROW_HEIGHT / 2}
              dominantBaseline="central"
              fill="var(--fg)"
              fontSize={12}
              fontWeight={column.primaryKey ? 600 : 400}
              fontFamily="var(--font-sans)"
            >
              {truncate(column.name, Math.max(4, availableName))}
              {!column.notNull && <tspan fill="var(--muted)">?</tspan>}
            </text>

            {showTypes && (
              <text
                x={width - PADDING_X}
                y={ROW_HEIGHT / 2}
                textAnchor="end"
                dominantBaseline="central"
                fill="var(--muted)"
                fontSize={11}
                fontFamily="var(--font-sans)"
              >
                {truncate(column.type, Math.max(4, typeChars))}
              </text>
            )}

            {/* Subtle comment indicator dot when comments are enabled */}
            {showComments && column.comment && (
              <circle
                cx={width - 5}
                cy={5}
                r={2}
                fill="var(--primary)"
                opacity={0.7}
                {...{ [EXPORT_SKIP]: "" }}
              />
            )}
          </g>
        );
      })}

      {/* Footer note when columns are filtered out or table has no visible columns */}
      {(table.hiddenColumnCount > 0 || table.visibleColumns.length === 0) && (
        <g transform={`translate(0, ${HEADER_HEIGHT + table.visibleColumns.length * ROW_HEIGHT})`}>
          <text
            x={width / 2}
            y={FOOTER_HEIGHT / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fill="var(--muted)"
            fontSize={10.5}
          >
            {table.hiddenColumnCount > 0
              ? `+ ${table.hiddenColumnCount} hidden column${table.hiddenColumnCount > 1 ? "s" : ""}`
              : "No columns"}
          </text>
        </g>
      )}
    </g>
  );
});
