import { AlertTriangle, Check, Code2, Info, KeyRound, Lock, RotateCcw } from "lucide-react";
import type { RowIdentityMode } from "../../lib/bindings";
import { formatShortcut } from "../../lib/shortcuts";
import { Badge, Button } from "../ui/primitives";

interface ChangesetBarProps {
  inserts: number;
  updates: number;
  deletes: number;
  /** How existing rows are identified (UPGRADE-2 row identity ladder). */
  identityMode: RowIdentityMode | null;
  /** Key columns (`uniqueKey` / `virtualKey`), shown in the badge. */
  identityColumns?: string[];
  /** Why the table is read-only when its constraints could not be read. */
  metadataWarning?: string | null;
  readOnly: boolean;
  committing: boolean;
  onPreviewSql: () => void;
  onCommit: () => void;
  onDiscard: () => void;
}

/** Explains the identity mode in effect (U2-08), so it is never a surprise on Save. */
function IdentityNotice({
  mode,
  columns,
  metadataWarning,
  compact,
}: {
  mode: RowIdentityMode | null;
  columns: string[];
  metadataWarning?: string | null;
  compact: boolean;
}) {
  if (mode === "readOnly") {
    return (
      <span className="flex items-center gap-1.5 text-[11px] text-muted">
        <Lock className="h-3.5 w-3.5 shrink-0 text-warning" />
        {metadataWarning
          ? `Editing disabled — ${metadataWarning}`
          : "Read-only view — inline editing is disabled."}
      </span>
    );
  }
  if (mode === "uniqueKey" || mode === "virtualKey") {
    const label = mode === "uniqueKey" ? "Unique Key" : "Virtual Key";
    return (
      <span
        title={`No Primary Key — rows are identified by the ${label.toLowerCase()} (${columns.join(", ")}); each statement must match exactly 1 row.`}
      >
        <Badge variant="dev">
          <KeyRound className="mr-1 inline h-3 w-3" />
          {label}
          {columns.length > 0 ? `: ${columns.join(", ")}` : ""}
        </Badge>
      </span>
    );
  }
  if (mode === "hiddenRowId") {
    return (
      <span
        className="flex items-center gap-1.5 text-[11px] text-muted"
        title="No Primary Key — rows identified by system row ID plus original values."
      >
        <Info className="h-3.5 w-3.5 shrink-0 text-primary" />
        {compact
          ? "No PK · system row ID"
          : "No Primary Key — rows identified by system row ID plus original values."}
      </span>
    );
  }
  if (mode === "allColumns") {
    return (
      <span className="flex items-center gap-1.5 text-[11px] font-medium text-warning">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        No Primary Key — updates/deletes match all comparable columns and roll back automatically
        unless exactly 1 row matches.
      </span>
    );
  }
  return null;
}

export function ChangesetBar({
  inserts,
  updates,
  deletes,
  identityMode,
  identityColumns = [],
  metadataWarning,
  readOnly,
  committing,
  onPreviewSql,
  onCommit,
  onDiscard,
}: ChangesetBarProps) {
  const total = inserts + updates + deletes;
  const rowEditsBlocked = identityMode === "readOnly" || identityMode === null;

  // Idle state: tell up front how rows of this table are identified (or why they are locked).
  if (total === 0) {
    const quiet =
      readOnly ||
      identityMode === null ||
      identityMode === "primaryKey" ||
      identityMode === "uniqueKey" ||
      identityMode === "virtualKey";
    if (quiet) return null;
    return (
      <div className="flex items-center gap-2 border-t border-border bg-surface px-3 py-1">
        <IdentityNotice
          mode={identityMode}
          columns={identityColumns}
          metadataWarning={metadataWarning}
          compact={false}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-warning/40 bg-warning/10 px-3 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="staging">
          {total} unsaved {total === 1 ? "change" : "changes"}
        </Badge>
        {inserts > 0 && <Badge variant="success">+{inserts} insert</Badge>}
        {updates > 0 && <Badge variant="staging">~{updates} update</Badge>}
        {deletes > 0 && <Badge variant="danger">-{deletes} delete</Badge>}
        {identityMode !== "primaryKey" && (
          <IdentityNotice
            mode={identityMode}
            columns={identityColumns}
            metadataWarning={metadataWarning}
            compact
          />
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <Button variant="outline" size="xs" onClick={onPreviewSql}>
          <Code2 className="h-3.5 w-3.5" />
          Preview SQL
        </Button>
        <Button variant="ghost" size="xs" onClick={onDiscard}>
          <RotateCcw className="h-3.5 w-3.5" />
          Revert All
        </Button>
        <Button
          variant="primary"
          size="xs"
          disabled={committing || readOnly || (rowEditsBlocked && (updates > 0 || deletes > 0))}
          onClick={onCommit}
          title={`Save changes (${formatShortcut("S")})`}
        >
          <Check className="h-3.5 w-3.5" />
          {committing ? "Saving..." : `Save (${formatShortcut("S")})`}
        </Button>
      </div>
    </div>
  );
}
