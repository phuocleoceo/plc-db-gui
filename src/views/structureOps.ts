import type { ColumnDef, DatabaseEngine, TableAlterOp } from "../lib/bindings";

const COMMENT_CAPABLE_ENGINES: ReadonlySet<DatabaseEngine> = new Set<DatabaseEngine>([
  "postgres",
  "mySql",
  "mssql",
  "oracle",
  "duckDb",
  "clickHouse",
]);

/** Whether the database engine natively supports table/column comment DDL. */
export function engineSupportsComments(engine?: DatabaseEngine | null): boolean {
  return Boolean(engine && COMMENT_CAPABLE_ENGINES.has(engine));
}

/** Normalizes a comment draft: trims outer whitespace and maps empty strings to `null`. */
export function normalizeComment(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Queues, replaces, or reverts a `setColumnComment` op for `column`.
 * Reverting back to the column's original comment removes the pending op.
 */
export function queueColumnCommentOp(
  pendingOps: TableAlterOp[],
  column: ColumnDef,
  nextComment: string | null,
): TableAlterOp[] {
  const original = normalizeComment(column.comment);
  const next = normalizeComment(nextComment);
  const withoutExisting = pendingOps.filter(
    (op) => !(op.op === "setColumnComment" && op.name === column.name),
  );
  if (next === original) {
    return withoutExisting;
  }
  return [
    ...withoutExisting,
    {
      op: "setColumnComment",
      name: column.name,
      comment: next,
      column,
    },
  ];
}

/**
 * Queues, replaces, or reverts a `setTableComment` op.
 * Reverting back to the table's original comment removes the pending op.
 */
export function queueTableCommentOp(
  pendingOps: TableAlterOp[],
  originalComment: string | null | undefined,
  nextComment: string | null,
): TableAlterOp[] {
  const original = normalizeComment(originalComment);
  const next = normalizeComment(nextComment);
  const withoutExisting = pendingOps.filter((op) => op.op !== "setTableComment");
  if (next === original) {
    return withoutExisting;
  }
  return [
    ...withoutExisting,
    {
      op: "setTableComment",
      comment: next,
    },
  ];
}

export function getEffectiveColumnComment(
  column: ColumnDef,
  pendingOps: TableAlterOp[],
): { comment: string | null; isPending: boolean } {
  for (let i = pendingOps.length - 1; i >= 0; i -= 1) {
    const op = pendingOps[i];
    if (op.op === "setColumnComment" && op.name === column.name) {
      return { comment: op.comment ?? null, isPending: true };
    }
  }
  return { comment: column.comment ?? null, isPending: false };
}

export function getEffectiveTableComment(
  originalComment: string | null | undefined,
  pendingOps: TableAlterOp[],
): { comment: string | null; isPending: boolean } {
  for (let i = pendingOps.length - 1; i >= 0; i -= 1) {
    const op = pendingOps[i];
    if (op.op === "setTableComment") {
      return { comment: op.comment ?? null, isPending: true };
    }
  }
  return { comment: originalComment ?? null, isPending: false };
}

export function describeAlterOp(op: TableAlterOp): string {
  switch (op.op) {
    case "addColumn":
      return `Add column "${op.column.name}"${op.column.comment ? " (with comment)" : ""}`;
    case "dropColumn":
      return `Drop column "${op.name}"`;
    case "renameColumn":
      return `Rename column "${op.old_name}" → "${op.new_name}"`;
    case "renameTable":
      return `Rename table → "${op.new_name}"`;
    case "alterColumn":
      return `Alter column "${op.column.name}"`;
    case "setColumnComment":
      return op.comment
        ? `Set comment on "${op.name}"`
        : `Clear comment on "${op.name}"`;
    case "setTableComment":
      return op.comment ? "Set table comment" : "Clear table comment";
    case "addIndex":
      return `Add index "${op.index.name}"`;
    case "dropIndex":
      return `Drop index "${op.name}"`;
    case "addForeignKey":
      return `Add FK "${op.fk.name}"`;
    case "dropForeignKey":
      return `Drop FK "${op.name}"`;
    case "setPrimaryKey":
      return `Set Primary Key (${op.columns.join(", ")})`;
    case "dropPrimaryKey":
      return op.name ? `Drop Primary Key "${op.name}"` : "Drop Primary Key";
    case "addUniqueConstraint":
      return `Add Unique "${op.constraint.name}" (${op.constraint.columns.join(", ")})`;
    case "dropUniqueConstraint":
      return `Drop Unique "${op.name}"`;
  }
}
