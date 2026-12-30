/**
 * Pure table sizing and layered auto-layout (adapted from plc-sql-visualizer).
 *
 * Sizing is estimated from character counts rather than DOM measurement so
 * layout runs synchronously before render, produces identical output for SVG
 * export, and avoids layout thrashing.
 */

import type { DiagramModel, DiagramNode, DiagramRelation, DiagramTable, Point, Positions } from "./types";

export const HEADER_HEIGHT = 34;
export const ROW_HEIGHT = 24;
export const FOOTER_HEIGHT = 22;
export const PADDING_X = 12;

const COLUMN_GAP = 22;
const BADGE_WIDTH = 38;
const NODE_MIN_WIDTH = 200;
const NODE_MAX_WIDTH = 420;

const CHAR_WIDTH_MONO = 7.25;
const CHAR_WIDTH_TITLE = 7.6;

export const LAYER_GAP = 90;
export const NODE_GAP = 56;
const COMPONENT_GAP = 110;
const WRAP_WIDTH = 2600;
const PLACEMENT_MARGIN = 24;

function estimate(text: string, charWidth: number): number {
  return text.length * charWidth;
}

export function tableLabel(table: DiagramTable): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

const sizeCache = new WeakMap<DiagramTable, { width: number; height: number }>();

/** Estimates node dimensions from the longest visible column and title. */
export function measureNode(table: DiagramTable): { width: number; height: number } {
  const cached = sizeCache.get(table);
  if (cached) return cached;

  let width = estimate(tableLabel(table), CHAR_WIDTH_TITLE) + PADDING_X * 2 + 24;

  for (const column of table.visibleColumns) {
    const hasBadge = column.primaryKey || column.foreignKey || column.unique;
    const row =
      estimate(column.name, CHAR_WIDTH_MONO) +
      COLUMN_GAP +
      estimate(column.type, CHAR_WIDTH_MONO) +
      PADDING_X * 2 +
      (hasBadge ? BADGE_WIDTH : 0);
    if (row > width) width = row;
  }

  const rowsHeight = table.visibleColumns.length * ROW_HEIGHT;
  const footerHeight = table.hiddenColumnCount > 0 || table.visibleColumns.length === 0 ? FOOTER_HEIGHT : 0;

  const size = {
    width: Math.round(Math.min(NODE_MAX_WIDTH, Math.max(NODE_MIN_WIDTH, width))),
    height: HEADER_HEIGHT + rowsHeight + footerHeight,
  };
  sizeCache.set(table, size);
  return size;
}

/**
 * Generates layered positions for all tables in `model`.
 * Parent (referenced) tables sit above child (referencing) tables.
 */
export function autoLayout(model: DiagramModel): Positions {
  const sizes = new Map(model.tables.map((t) => [t.id, measureNode(t)]));
  const ids = model.tables.map((t) => t.id);
  const index = new Map(ids.map((id, i) => [id, i]));

  const neighbours = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));
  const parents = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));

  for (const r of model.relations) {
    if (r.fromTableId === r.toTableId) continue;
    if (!neighbours.has(r.fromTableId) || !neighbours.has(r.toTableId)) continue;
    neighbours.get(r.fromTableId)!.add(r.toTableId);
    neighbours.get(r.toTableId)!.add(r.fromTableId);
    parents.get(r.fromTableId)!.add(r.toTableId);
  }

  const components = findComponents(ids, neighbours);
  const positions: Positions = {};

  let rowX = 0;
  let rowY = 0;
  let rowHeight = 0;

  for (const component of components) {
    const layers = assignLayers(component, parents);
    orderLayers(layers, neighbours, index);
    const local = placeLayers(layers, sizes);

    for (const [id, point] of Object.entries(local.positions)) {
      positions[id] = { x: point.x + rowX, y: point.y + rowY };
    }

    rowX += local.width + COMPONENT_GAP;
    rowHeight = Math.max(rowHeight, local.height);

    if (rowX > WRAP_WIDTH) {
      rowX = 0;
      rowY += rowHeight + COMPONENT_GAP;
      rowHeight = 0;
    }
  }

  return positions;
}

function findComponents(ids: string[], neighbours: Map<string, Set<string>>): string[][] {
  const seen = new Set<string>();
  const components: string[][] = [];

  for (const id of ids) {
    if (seen.has(id)) continue;
    const group: string[] = [id];
    seen.add(id);
    for (let head = 0; head < group.length; head++) {
      for (const next of neighbours.get(group[head]) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        group.push(next);
      }
    }
    components.push(group);
  }

  return components;
}

function assignLayers(component: string[], parents: Map<string, Set<string>>): string[][] {
  const inComponent = new Set(component);
  const depth = new Map<string, number>(component.map((id) => [id, 0]));
  const limit = component.length - 1;

  const children = new Map<string, string[]>();
  for (const id of component) {
    for (const parent of parents.get(id) ?? []) {
      if (!inComponent.has(parent)) continue;
      const list = children.get(parent);
      if (list) list.push(id);
      else children.set(parent, [id]);
    }
  }

  const queue = [...component];
  const queued = new Set(component);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    queued.delete(id);

    let deepest = 0;
    for (const parent of parents.get(id) ?? []) {
      if (!inComponent.has(parent)) continue;
      deepest = Math.max(deepest, (depth.get(parent) ?? 0) + 1);
    }
    deepest = Math.min(deepest, limit);
    if (deepest <= (depth.get(id) ?? 0)) continue;
    depth.set(id, deepest);

    for (const child of children.get(id) ?? []) {
      if (queued.has(child)) continue;
      queued.add(child);
      queue.push(child);
    }
  }

  let maxDepth = 0;
  for (const value of depth.values()) if (value > maxDepth) maxDepth = value;
  const layers: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const id of component) layers[depth.get(id) ?? 0].push(id);
  return layers.filter((layer) => layer.length > 0);
}

function orderLayers(
  layers: string[][],
  neighbours: Map<string, Set<string>>,
  fallbackOrder: Map<string, number>,
): void {
  const positionInLayer = new Map<string, number>();
  for (const layer of layers) layer.forEach((id, i) => positionInLayer.set(id, i));

  let referenceSet = new Set<string>();
  const barycenter = (id: string): number => {
    let sum = 0;
    let count = 0;
    for (const n of neighbours.get(id) ?? []) {
      if (!referenceSet.has(n)) continue;
      sum += positionInLayer.get(n) ?? 0;
      count++;
    }
    if (count === 0) return positionInLayer.get(id) ?? 0;
    return sum / count;
  };

  for (let sweep = 0; sweep < 4; sweep++) {
    const downward = sweep % 2 === 0;
    const order = downward
      ? layers.map((_, i) => i).slice(1)
      : layers
          .map((_, i) => i)
          .slice(0, -1)
          .reverse();

    for (const i of order) {
      referenceSet = new Set(layers[downward ? i - 1 : i + 1]);
      const scored = layers[i].map((id) => ({ id, score: barycenter(id) }));
      scored.sort(
        (a, b) =>
          a.score - b.score || (fallbackOrder.get(a.id) ?? 0) - (fallbackOrder.get(b.id) ?? 0),
      );
      layers[i] = scored.map((s) => s.id);
      layers[i].forEach((id, index) => positionInLayer.set(id, index));
    }
  }
}

function placeLayers(
  layers: string[][],
  sizes: Map<string, { width: number; height: number }>,
): { positions: Positions; width: number; height: number } {
  const widths = layers.map(
    (layer) =>
      layer.reduce((sum, id) => sum + (sizes.get(id)?.width ?? NODE_MIN_WIDTH), 0) +
      NODE_GAP * Math.max(0, layer.length - 1),
  );
  const totalWidth = Math.max(...widths, NODE_MIN_WIDTH);

  const positions: Positions = {};
  let y = 0;

  layers.forEach((layer, i) => {
    let x = (totalWidth - widths[i]) / 2;
    let tallest = 0;
    for (const id of layer) {
      const size = sizes.get(id) ?? { width: NODE_MIN_WIDTH, height: HEADER_HEIGHT };
      positions[id] = { x: Math.round(x), y: Math.round(y) };
      x += size.width + NODE_GAP;
      tallest = Math.max(tallest, size.height);
    }
    y += tallest + LAYER_GAP;
  });

  return { positions, width: totalWidth, height: Math.max(0, y - LAYER_GAP) };
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function overlapsAny(candidate: Rect, occupied: Rect[]): boolean {
  for (const r of occupied) {
    if (
      candidate.x < r.x + r.width + PLACEMENT_MARGIN &&
      candidate.x + candidate.width + PLACEMENT_MARGIN > r.x &&
      candidate.y < r.y + r.height + PLACEMENT_MARGIN &&
      candidate.y + candidate.height + PLACEMENT_MARGIN > r.y
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Places newly added tables without disturbing any already-placed tables.
 * Prefers `anchorPoint` (for drag-and-drop), then near a related existing node,
 * then to the right of existing bounds.
 */
export function placeNewTables(
  existingNodes: DiagramNode[],
  newTables: DiagramTable[],
  relations: DiagramRelation[],
  anchorPoint?: Point | null,
): Positions {
  const result: Positions = {};
  if (newTables.length === 0) return result;

  const occupied: Rect[] = existingNodes.map((n) => ({
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
  }));
  const existingById = new Map(existingNodes.map((n) => [n.id, n]));

  let baseRightX = 0;
  let baseTopY = 0;
  if (existingNodes.length > 0) {
    baseRightX = Math.max(...existingNodes.map((n) => n.x + n.width)) + NODE_GAP;
    baseTopY = Math.min(...existingNodes.map((n) => n.y));
  }

  for (let i = 0; i < newTables.length; i++) {
    const table = newTables[i];
    const size = measureNode(table);

    if (anchorPoint && i === 0) {
      const point = {
        x: Math.round(anchorPoint.x - size.width / 2),
        y: Math.round(anchorPoint.y - HEADER_HEIGHT / 2),
      };
      result[table.id] = point;
      occupied.push({ ...point, ...size });
      continue;
    }

    // Try placing near a directly related existing table (parent above, child below, or side).
    let relatedAnchor: DiagramNode | null = null;
    let isChildOfAnchor = false;
    for (const rel of relations) {
      if (rel.fromTableId === table.id && existingById.has(rel.toTableId)) {
        relatedAnchor = existingById.get(rel.toTableId)!;
        isChildOfAnchor = true;
        break;
      }
      if (rel.toTableId === table.id && existingById.has(rel.fromTableId)) {
        relatedAnchor = existingById.get(rel.fromTableId)!;
        isChildOfAnchor = false;
        break;
      }
    }

    const candidates: Point[] = [];
    if (relatedAnchor) {
      const primaryY = isChildOfAnchor
        ? relatedAnchor.y + relatedAnchor.height + LAYER_GAP
        : relatedAnchor.y - size.height - LAYER_GAP;
      const secondaryY = isChildOfAnchor
        ? relatedAnchor.y - size.height - LAYER_GAP
        : relatedAnchor.y + relatedAnchor.height + LAYER_GAP;

      candidates.push(
        { x: relatedAnchor.x, y: primaryY },
        { x: relatedAnchor.x + relatedAnchor.width + NODE_GAP, y: relatedAnchor.y },
        { x: relatedAnchor.x - size.width - NODE_GAP, y: relatedAnchor.y },
        { x: relatedAnchor.x + relatedAnchor.width + NODE_GAP, y: primaryY },
        { x: relatedAnchor.x - size.width - NODE_GAP, y: primaryY },
        { x: relatedAnchor.x, y: secondaryY },
      );
    }

    // Fallback grid slots starting to the right of existing diagram.
    for (let step = 0; step < 24; step++) {
      const col = step % 4;
      const row = Math.floor(step / 4);
      candidates.push({
        x: Math.round(baseRightX + col * (size.width + NODE_GAP)),
        y: Math.round(baseTopY + row * (size.height + LAYER_GAP)),
      });
    }

    const chosen =
      candidates.find((pt) => !overlapsAny({ x: pt.x, y: pt.y, ...size }, occupied)) ??
      candidates[candidates.length - 1];

    const snapped = { x: Math.round(chosen.x), y: Math.round(chosen.y) };
    result[table.id] = snapped;
    occupied.push({ ...snapped, ...size });
  }

  return result;
}

const ORIGIN: Point = { x: 0, y: 0 };

/**
 * Combines model tables with positions into renderable nodes, reusing previous
 * object identities when table & coordinates are unchanged (`React.memo`).
 */
export function buildNodes(
  model: DiagramModel,
  positions: Positions,
  previous?: DiagramNode[],
): DiagramNode[] {
  const reusable = previous?.length ? new Map(previous.map((node) => [node.id, node])) : null;

  return model.tables.map((table) => {
    const point = positions[table.id] ?? ORIGIN;
    const old = reusable?.get(table.id);
    if (old && old.table === table && old.x === point.x && old.y === point.y) return old;

    const size = measureNode(table);
    return { id: table.id, table, x: point.x, y: point.y, ...size };
  });
}
