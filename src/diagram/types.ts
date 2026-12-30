import type { TableKind } from "../lib/bindings";

/** World-space point (before viewport zoom/pan). */
export interface Point {
  x: number;
  y: number;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Manual table positions keyed by normalized table ID. */
export type Positions = Record<string, Point>;

export type ColumnFilterMode = "all" | "keys" | "primaryKey";

export interface ForeignKeyTarget {
  constraintName: string;
  refSchema: string | null;
  refTable: string;
  refColumn: string;
  onDelete: string | null;
  onUpdate: string | null;
}

export interface DiagramColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  unique: boolean;
  foreignKey: boolean;
  autoIncrement: boolean;
  defaultValue: string | null;
  comment: string | null;
  fkTargets: ForeignKeyTarget[];
}

export interface DiagramTable {
  /** Normalized identifier (`schema.name` lowercased, or `name` lowercased). */
  id: string;
  schema: string | null;
  name: string;
  kind: TableKind;
  /** Full list of columns (used for export & metadata). */
  columns: DiagramColumn[];
  /** Columns currently rendered on the card after applying `columnFilter`. */
  visibleColumns: DiagramColumn[];
  hiddenColumnCount: number;
  foreignKeyCount: number;
  comment: string | null;
  order: number;
}

export interface DiagramRelation {
  id: string;
  name: string | null;
  /** Child table containing the foreign key ("many" side unless `oneToOne`). */
  fromTableId: string;
  fromColumns: string[];
  /** Parent / referenced table ("one" side). */
  toTableId: string;
  toColumns: string[];
  /** Any FK column allows NULL → parent end is zero-or-one (dashed line). */
  optional: boolean;
  /** FK columns cover the full PK or a non-partial UNIQUE key → one-to-one. */
  oneToOne: boolean;
  onDelete: string | null;
  onUpdate: string | null;
}

export interface DiagramModel {
  tables: DiagramTable[];
  relations: DiagramRelation[];
}

export interface DiagramNode {
  id: string;
  table: DiagramTable;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiagramEdge {
  id: string;
  relation: DiagramRelation;
  from: DiagramNode;
  to: DiagramNode;
  path: string;
  fromPoint: Point;
  toPoint: Point;
  fromAngle: number;
  toAngle: number;
  labelPoint: Point;
}

export const EMPTY_DIAGRAM_MODEL: DiagramModel = {
  tables: [],
  relations: [],
};
