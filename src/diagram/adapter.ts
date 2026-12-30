import type { ForeignKeyDef, TableStructure } from "../lib/bindings";
import type {
  ColumnFilterMode,
  DiagramColumn,
  DiagramModel,
  DiagramRelation,
  DiagramTable,
  ForeignKeyTarget,
} from "./types";

/** Stable normalized identifier for a table (`schema.name` lowercased). */
export function makeTableId(schema: string | null | undefined, name: string): string {
  const s = schema?.trim();
  const n = name.trim();
  return s ? `${s}.${n}`.toLowerCase() : n.toLowerCase();
}

/** Human-readable `schema.name` (or just `name`). */
export function formatTableLabel(schema: string | null | undefined, name: string): string {
  const s = schema?.trim();
  return s ? `${s}.${name}` : name;
}

function normalizedSetKey(cols: string[]): string {
  return [...new Set(cols.map((c) => c.toLowerCase()))].sort().join("\u0000");
}

function collectUniqueKeySets(structure: TableStructure): {
  singleColumnUniques: Set<string>;
  uniqueKeySets: Set<string>;
} {
  const singleColumnUniques = new Set<string>();
  const uniqueKeySets = new Set<string>();

  const addGroup = (cols: string[]) => {
    if (cols.length === 0) return;
    uniqueKeySets.add(normalizedSetKey(cols));
    if (cols.length === 1) {
      singleColumnUniques.add(cols[0].toLowerCase());
    }
  };

  for (const u of structure.uniqueConstraints ?? []) {
    addGroup(u.columns);
  }
  for (const idx of structure.indexes ?? []) {
    if (idx.isUnique && !idx.isPrimary && !idx.isPartial) {
      addGroup(idx.columns);
    }
  }

  return { singleColumnUniques, uniqueKeySets };
}

function filterColumns(columns: DiagramColumn[], mode: ColumnFilterMode): DiagramColumn[] {
  if (mode === "all") return columns;
  if (mode === "primaryKey") return columns.filter((c) => c.primaryKey);
  return columns.filter((c) => c.primaryKey || c.foreignKey || c.unique);
}

/**
 * Resolves the target table ID of a foreign key against the tables currently
 * present in the diagram, tolerating default-schema omissions and casing.
 */
function resolveTargetTableId(
  fk: ForeignKeyDef,
  sourceSchema: string | null,
  byId: Map<string, DiagramTable>,
  byName: Map<string, DiagramTable[]>,
): string | null {
  const exact = makeTableId(fk.refSchema ?? null, fk.refTable);
  if (byId.has(exact)) return exact;

  if (!fk.refSchema && sourceSchema) {
    const sameSchema = makeTableId(sourceSchema, fk.refTable);
    if (byId.has(sameSchema)) return sameSchema;
  }

  const nameMatches = byName.get(fk.refTable.toLowerCase());
  if (nameMatches && nameMatches.length === 1) {
    return nameMatches[0].id;
  }

  return null;
}

/**
 * Builds a pure `DiagramModel` from loaded `TableStructure` metadata.
 * Relations are included only when both endpoints are present in `structures`.
 */
export function buildDiagramModel(
  structures: TableStructure[],
  columnFilter: ColumnFilterMode = "all",
): DiagramModel {
  const tables: DiagramTable[] = [];
  const byId = new Map<string, DiagramTable>();
  const byName = new Map<string, DiagramTable[]>();
  const pkKeyByTable = new Map<string, string>();
  const uniqueKeysByTable = new Map<string, Set<string>>();

  structures.forEach((structure, order) => {
    const schema = structure.schema?.trim() || null;
    const id = makeTableId(schema, structure.name);
    if (byId.has(id)) return;

    const pkColumns =
      structure.primaryKey?.columns?.length
        ? structure.primaryKey.columns
        : structure.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const pkSet = new Set(pkColumns.map((c) => c.toLowerCase()));
    if (pkColumns.length > 0) {
      pkKeyByTable.set(id, normalizedSetKey(pkColumns));
    }

    const { singleColumnUniques, uniqueKeySets } = collectUniqueKeySets(structure);
    uniqueKeysByTable.set(id, uniqueKeySets);

    // Map outgoing FK metadata onto each participating column for badges & tooltips.
    const fkTargetsByCol = new Map<string, ForeignKeyTarget[]>();
    for (const fk of structure.foreignKeys ?? []) {
      fk.columns.forEach((col, i) => {
        const key = col.toLowerCase();
        const list = fkTargetsByCol.get(key) ?? [];
        list.push({
          constraintName: fk.name,
          refSchema: fk.refSchema ?? null,
          refTable: fk.refTable,
          refColumn: fk.refColumns[i] ?? fk.refColumns[0] ?? "",
          onDelete: fk.onDelete ?? null,
          onUpdate: fk.onUpdate ?? null,
        });
        fkTargetsByCol.set(key, list);
      });
    }

    const columns: DiagramColumn[] = structure.columns.map((col) => {
      const lower = col.name.toLowerCase();
      const fkTargets = fkTargetsByCol.get(lower) ?? [];
      return {
        name: col.name,
        type: col.dataType,
        notNull: !col.nullable,
        primaryKey: col.isPrimaryKey || pkSet.has(lower),
        unique: singleColumnUniques.has(lower),
        foreignKey: fkTargets.length > 0,
        autoIncrement: col.isAutoIncrement,
        defaultValue: col.defaultValue ?? null,
        comment: col.comment ?? null,
        fkTargets,
      };
    });

    const visibleColumns = filterColumns(columns, columnFilter);
    const table: DiagramTable = {
      id,
      schema,
      name: structure.name,
      kind: structure.kind,
      columns,
      visibleColumns,
      hiddenColumnCount: columns.length - visibleColumns.length,
      foreignKeyCount: structure.foreignKeys?.length ?? 0,
      comment: structure.comment ?? null,
      order,
    };

    tables.push(table);
    byId.set(id, table);
    const lowerName = structure.name.toLowerCase();
    const bucket = byName.get(lowerName);
    if (bucket) bucket.push(table);
    else byName.set(lowerName, [table]);
  });

  // Build visible relations between tables currently in the diagram.
  const relations: DiagramRelation[] = [];
  const seenRelationKeys = new Set<string>();

  for (const structure of structures) {
    const schema = structure.schema?.trim() || null;
    const fromTableId = makeTableId(schema, structure.name);
    const fromTable = byId.get(fromTableId);
    if (!fromTable) continue;

    const colByLower = new Map(fromTable.columns.map((c) => [c.name.toLowerCase(), c]));
    const pkKey = pkKeyByTable.get(fromTableId);
    const uniqueKeys = uniqueKeysByTable.get(fromTableId);

    (structure.foreignKeys ?? []).forEach((fk, idx) => {
      if (fk.columns.length === 0) return;
      const toTableId = resolveTargetTableId(fk, schema, byId, byName);
      if (!toTableId) return;

      const dedupeKey = [
        fromTableId,
        fk.columns.map((c) => c.toLowerCase()).join(","),
        toTableId,
        fk.refColumns.map((c) => c.toLowerCase()).join(","),
      ].join("|");
      if (seenRelationKeys.has(dedupeKey)) return;
      seenRelationKeys.add(dedupeKey);

      const optional = fk.columns.some((col) => {
        const meta = colByLower.get(col.toLowerCase());
        return meta ? !meta.notNull : false;
      });

      const fkSetKey = normalizedSetKey(fk.columns);
      const oneToOne =
        (pkKey !== undefined && fkSetKey === pkKey) || Boolean(uniqueKeys?.has(fkSetKey));

      relations.push({
        id: `${fromTableId}->${toTableId}:${fk.name || idx}`,
        name: fk.name || null,
        fromTableId,
        fromColumns: fk.columns,
        toTableId,
        toColumns: fk.refColumns,
        optional,
        oneToOne,
        onDelete: fk.onDelete ?? null,
        onUpdate: fk.onUpdate ?? null,
      });
    });
  }

  return { tables, relations };
}
