/**
 * Edge routing and crow's foot cardinality markers (adapted from plc-sql-visualizer).
 */

import type { Bounds, DiagramEdge, DiagramNode, DiagramRelation, Point } from "./types";

type Side = "top" | "right" | "bottom" | "left";

const SIDE_ANGLE: Record<Side, number> = {
  top: -Math.PI / 2,
  right: 0,
  bottom: Math.PI / 2,
  left: Math.PI,
};

const CURVE_MIN = 40;
const CURVE_MAX = 140;
const SELF_LOOP = 46;

function center(node: DiagramNode): Point {
  return { x: node.x + node.width / 2, y: node.y + node.height / 2 };
}

function pickSide(node: DiagramNode, target: Point): Side {
  const c = center(node);
  const dx = target.x - c.x;
  const dy = target.y - c.y;
  if (Math.abs(dx) / (node.width / 2) > Math.abs(dy) / (node.height / 2)) {
    return dx >= 0 ? "right" : "left";
  }
  return dy >= 0 ? "bottom" : "top";
}

function anchor(node: DiagramNode, side: Side, offset: number): Point {
  switch (side) {
    case "top":
      return { x: node.x + node.width * offset, y: node.y };
    case "bottom":
      return { x: node.x + node.width * offset, y: node.y + node.height };
    case "left":
      return { x: node.x, y: node.y + node.height * offset };
    case "right":
      return { x: node.x + node.width, y: node.y + node.height * offset };
  }
}

function selfLoopPath(
  node: DiagramNode,
  slot = 0,
): Omit<DiagramEdge, "id" | "relation" | "from" | "to"> {
  const x = node.x + node.width;
  const top = node.y + node.height * 0.3;
  const bottom = node.y + node.height * 0.7;
  const out = x + SELF_LOOP + slot * 22;

  return {
    path: `M ${x} ${top} C ${out} ${top}, ${out} ${bottom}, ${x} ${bottom}`,
    fromPoint: { x, y: bottom },
    toPoint: { x, y: top },
    fromAngle: 0,
    toAngle: 0,
    labelPoint: { x: out - 4, y: (top + bottom) / 2 },
  };
}

function bezierMidpoint(p0: Point, p1: Point, p2: Point, p3: Point): Point {
  return {
    x: (p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8,
    y: (p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8,
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

export function buildEdge(
  relation: DiagramRelation,
  from: DiagramNode,
  to: DiagramNode,
  slot = 0,
  slotCount = 1,
): DiagramEdge {
  if (from.id === to.id) {
    return { id: relation.id, relation, from, to, ...selfLoopPath(from, slot) };
  }

  const fromSide = pickSide(from, center(to));
  const toSide = pickSide(to, center(from));

  const offset = slotCount <= 1 ? 0.5 : 0.25 + (0.5 * slot) / (slotCount - 1);
  const fromPoint = anchor(from, fromSide, offset);
  const toPoint = anchor(to, toSide, offset);

  const distance = Math.hypot(toPoint.x - fromPoint.x, toPoint.y - fromPoint.y);
  const tension = Math.min(CURVE_MAX, Math.max(CURVE_MIN, distance * 0.4));

  const c1 = {
    x: fromPoint.x + Math.cos(SIDE_ANGLE[fromSide]) * tension,
    y: fromPoint.y + Math.sin(SIDE_ANGLE[fromSide]) * tension,
  };
  const c2 = {
    x: toPoint.x + Math.cos(SIDE_ANGLE[toSide]) * tension,
    y: toPoint.y + Math.sin(SIDE_ANGLE[toSide]) * tension,
  };

  return {
    id: relation.id,
    relation,
    from,
    to,
    path: `M ${round(fromPoint.x)} ${round(fromPoint.y)} C ${round(c1.x)} ${round(c1.y)}, ${round(c2.x)} ${round(c2.y)}, ${round(toPoint.x)} ${round(toPoint.y)}`,
    fromPoint,
    toPoint,
    fromAngle: SIDE_ANGLE[fromSide],
    toAngle: SIDE_ANGLE[toSide],
    labelPoint: bezierMidpoint(fromPoint, c1, c2, toPoint),
  };
}

function pairKey(relation: DiagramRelation): string {
  return [relation.fromTableId, relation.toTableId].sort().join("~");
}

export function buildEdges(
  relations: DiagramRelation[],
  nodes: DiagramNode[],
  previous?: DiagramEdge[],
): DiagramEdge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pairCount = new Map<string, number>();

  const usable = relations.filter((r) => byId.has(r.fromTableId) && byId.has(r.toTableId));
  for (const r of usable) {
    const key = pairKey(r);
    pairCount.set(key, (pairCount.get(key) ?? 0) + 1);
  }

  const reusable = previous?.length ? new Map(previous.map((edge) => [edge.id, edge])) : null;
  const used = new Map<string, number>();

  return usable.map((r) => {
    const key = pairKey(r);
    const slot = used.get(key) ?? 0;
    used.set(key, slot + 1);

    const from = byId.get(r.fromTableId)!;
    const to = byId.get(r.toTableId)!;
    const old = reusable?.get(r.id);
    if (old && old.relation === r && old.from === from && old.to === to) return old;

    return buildEdge(r, from, to, slot, pairCount.get(key)!);
  });
}

export function getBounds(nodes: DiagramNode[], padding = 48): Bounds {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x + node.width > maxX) maxX = node.x + node.width;
    if (node.y + node.height > maxY) maxY = node.y + node.height;
  }

  return {
    minX: minX - padding,
    minY: minY - padding,
    maxX: maxX + padding + SELF_LOOP,
    maxY: maxY + padding,
  };
}

export interface MarkerSpec {
  kind: "many" | "one" | "zero-one" | "one-one";
  point: Point;
  angle: number;
}

export function edgeMarkers(edge: DiagramEdge): { from: MarkerSpec; to: MarkerSpec } {
  return {
    from: {
      kind: edge.relation.oneToOne ? "one" : "many",
      point: edge.fromPoint,
      angle: edge.fromAngle,
    },
    to: {
      kind: edge.relation.optional ? "zero-one" : "one-one",
      point: edge.toPoint,
      angle: edge.toAngle,
    },
  };
}
