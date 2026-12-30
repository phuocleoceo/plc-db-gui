import { memo } from "react";
import { EXPORT_SKIP } from "../../diagram/export";
import { edgeMarkers, type MarkerSpec } from "../../diagram/geometry";
import { tableLabel } from "../../diagram/layout";
import type { DiagramEdge } from "../../diagram/types";

const MARKER_OFFSET = 2;
const FOOT_LENGTH = 11;
const FOOT_SPREAD = 6;
const BAR_HALF = 6;
const CIRCLE_R = 4;

function Marker({ spec, stroke }: { spec: MarkerSpec; stroke: string }) {
  const degrees = (spec.angle * 180) / Math.PI;
  const transform = `translate(${spec.point.x}, ${spec.point.y}) rotate(${degrees})`;

  switch (spec.kind) {
    case "many":
      return (
        <g transform={transform} stroke={stroke} fill="none">
          <path
            d={`M ${MARKER_OFFSET + FOOT_LENGTH} ${-FOOT_SPREAD} L ${MARKER_OFFSET} 0 L ${MARKER_OFFSET + FOOT_LENGTH} ${FOOT_SPREAD}`}
            strokeWidth={1.5}
          />
          <line
            x1={MARKER_OFFSET}
            y1={0}
            x2={MARKER_OFFSET + FOOT_LENGTH}
            y2={0}
            strokeWidth={1.5}
          />
        </g>
      );
    case "one":
      return (
        <g transform={transform} stroke={stroke} fill="none">
          <line
            x1={MARKER_OFFSET + 6}
            y1={-BAR_HALF}
            x2={MARKER_OFFSET + 6}
            y2={BAR_HALF}
            strokeWidth={1.5}
          />
        </g>
      );
    case "one-one":
      return (
        <g transform={transform} stroke={stroke} fill="none">
          <line
            x1={MARKER_OFFSET + 4}
            y1={-BAR_HALF}
            x2={MARKER_OFFSET + 4}
            y2={BAR_HALF}
            strokeWidth={1.5}
          />
          <line
            x1={MARKER_OFFSET + 9}
            y1={-BAR_HALF}
            x2={MARKER_OFFSET + 9}
            y2={BAR_HALF}
            strokeWidth={1.5}
          />
        </g>
      );
    case "zero-one":
      return (
        <g transform={transform} stroke={stroke} fill="none">
          <circle
            cx={MARKER_OFFSET + CIRCLE_R + 1}
            cy={0}
            r={CIRCLE_R}
            fill="var(--bg)"
            strokeWidth={1.5}
          />
          <line
            x1={MARKER_OFFSET + 13}
            y1={-BAR_HALF}
            x2={MARKER_OFFSET + 13}
            y2={BAR_HALF}
            strokeWidth={1.5}
          />
        </g>
      );
  }
}

export interface RelationEdgeProps {
  edge: DiagramEdge;
  highlighted: boolean;
  dimmed: boolean;
  showLabels: boolean;
}

export const RelationEdge = memo(function RelationEdge({
  edge,
  highlighted,
  dimmed,
  showLabels,
}: RelationEdgeProps) {
  const markers = edgeMarkers(edge);
  const stroke = highlighted ? "var(--primary)" : "var(--diagram-edge)";
  const label = edge.relation.name ?? edge.relation.fromColumns.join(", ");
  const fromMapping = `${tableLabel(edge.from.table)}.${edge.relation.fromColumns.join(", ")}`;
  const toMapping = `${tableLabel(edge.to.table)}.${edge.relation.toColumns.join(", ")}`;
  const cardinality = `${edge.relation.oneToOne ? "1" : "N"} : ${edge.relation.optional ? "0..1" : "1"}`;
  const actions = [
    edge.relation.onDelete ? `ON DELETE ${edge.relation.onDelete}` : null,
    edge.relation.onUpdate ? `ON UPDATE ${edge.relation.onUpdate}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <g
      style={{ opacity: dimmed ? 0.15 : 1, transition: "opacity 120ms" }}
      data-tip-kind="relation"
      data-tip-name={edge.relation.name ?? "Foreign Key"}
      data-tip-from={fromMapping}
      data-tip-to={toMapping}
      data-tip-cardinality={cardinality}
      data-tip-actions={actions || undefined}
    >
      {/* Invisible wide hit-target for effortless edge hover tooltips */}
      <path
        d={edge.path}
        fill="none"
        stroke="transparent"
        strokeWidth={12}
        className="cursor-pointer"
        {...{ [EXPORT_SKIP]: "" }}
      />

      <path
        d={edge.path}
        fill="none"
        stroke={stroke}
        strokeWidth={highlighted ? 2 : 1.5}
        strokeDasharray={edge.relation.optional ? "6 4" : undefined}
      />
      <Marker spec={markers.from} stroke={stroke} />
      <Marker spec={markers.to} stroke={stroke} />

      {showLabels && (
        <text
          x={edge.labelPoint.x}
          y={edge.labelPoint.y}
          textAnchor="middle"
          dominantBaseline="central"
          fill={highlighted ? "var(--primary)" : "var(--muted)"}
          fontSize={10}
          fontWeight={highlighted ? 600 : 400}
          paintOrder="stroke"
          stroke="var(--diagram-edge-halo)"
          strokeWidth={4}
          strokeLinejoin="round"
        >
          {label}
        </text>
      )}
    </g>
  );
});
