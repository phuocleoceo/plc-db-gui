import { Check, Code2, RotateCcw } from "lucide-react";
import { Badge, Button } from "../ui/primitives";

interface ChangesetBarProps {
  inserts: number;
  updates: number;
  deletes: number;
  hasPrimaryKey: boolean;
  readOnly: boolean;
  committing: boolean;
  onPreviewSql: () => void;
  onCommit: () => void;
  onDiscard: () => void;
}

export function ChangesetBar({
  inserts,
  updates,
  deletes,
  hasPrimaryKey,
  readOnly,
  committing,
  onPreviewSql,
  onCommit,
  onDiscard,
}: ChangesetBarProps) {
  const total = inserts + updates + deletes;
  if (total === 0) return null;

  return (
    <div className="flex items-center justify-between border-t border-warning/40 bg-warning/10 px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-foreground">Pending Changeset:</span>
        {inserts > 0 && <Badge variant="success">+{inserts} insert</Badge>}
        {updates > 0 && <Badge variant="staging">~{updates} update</Badge>}
        {deletes > 0 && <Badge variant="danger">-{deletes} delete</Badge>}
        {!hasPrimaryKey && (
          <span className="text-[11px] font-medium text-danger">
            Warning: Table has no Primary Key (UPDATE/DELETE blocked)
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <Button variant="outline" size="xs" onClick={onPreviewSql}>
          <Code2 className="h-3.5 w-3.5" />
          Preview SQL
        </Button>
        <Button variant="ghost" size="xs" onClick={onDiscard}>
          <RotateCcw className="h-3.5 w-3.5" />
          Discard
        </Button>
        <Button
          variant="primary"
          size="xs"
          disabled={committing || readOnly || (!hasPrimaryKey && (updates > 0 || deletes > 0))}
          onClick={onCommit}
        >
          <Check className="h-3.5 w-3.5" />
          {committing ? "Committing..." : "Commit Transaction"}
        </Button>
      </div>
    </div>
  );
}
