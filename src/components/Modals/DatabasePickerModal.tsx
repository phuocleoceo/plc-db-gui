import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Database, Loader2, Plus, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api, type ActiveSessionInfo, type ConnectionConfig, type DatabaseInfo } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { errorText } from "../../lib/format";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { Badge, Button, Input, ModalDialog } from "../ui/primitives";

export interface DatabasePickerTarget {
  conn: ConnectionConfig;
  session: ActiveSessionInfo;
}

const ROW_HEIGHT = 28;
const NO_DATABASES: DatabaseInfo[] = [];

/**
 * Lets the user switch the active database of an open multi-database SQL session
 * (e.g. PostgreSQL, MSSQL, MySQL) without cluttering the Object Tree with a Databases branch.
 */
export function DatabasePickerModal({
  target,
  onClose,
}: {
  target: DatabasePickerTarget | null;
  onClose: () => void;
}) {
  return (
    <ModalDialog
      open={target !== null}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
      title={target ? `Switch Database: ${target.conn.name}` : "Switch Database"}
      description="Choose which database this connection should browse and query."
      className="max-w-md"
    >
      {target && <DatabasePickerBody key={target.session.sessionId} target={target} onClose={onClose} />}
    </ModalDialog>
  );
}

function DatabasePickerBody({
  target,
  onClose,
}: {
  target: DatabasePickerTarget;
  onClose: () => void;
}) {
  const { conn, session } = target;
  const databases = useSchemaStore((s) => s.bySession[session.sessionId]?.databases ?? NO_DATABASES);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const switchSessionDatabase = useConnectionStore((s) => s.switchSessionDatabase);
  const pushToast = useUiStore((s) => s.pushToast);

  const currentDb = useMemo(() => {
    const def = databases.find((d) => d.isDefault)?.name;
    return def ?? session.database ?? conn.database ?? "";
  }, [databases, session.database, conn.database]);

  const [selectedDb, setSelectedDb] = useState<string>(currentDb);
  const [filter, setFilter] = useState("");
  const [switching, setSwitching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newDbOpen, setNewDbOpen] = useState(false);
  const [newDbName, setNewDbName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const canCreateDb =
    !conn.readOnly &&
    (conn.engine === "postgres" || conn.engine === "mySql" || conn.engine === "mssql");

  const handleCreateDb = async () => {
    const name = newDbName.trim();
    if (!name) return;
    setCreating(true);
    setError(null);
    try {
      await api.createDatabase(session.sessionId, name);
      setNewDbName("");
      setNewDbOpen(false);
      await loadSessionMetadata(session.sessionId, true);
      setSelectedDb(name);
      pushToast({ kind: "success", title: `Created database "${name}"` });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCreating(false);
    }
  };

  const matches = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle
      ? databases.filter((d) => d.name.toLowerCase().includes(needle))
      : databases;
  }, [databases, filter]);

  const virtualizer = useVirtualizer({
    count: matches.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });

  const applySwitch = async (dbName: string) => {
    if (!dbName || dbName === currentDb) {
      onClose();
      return;
    }
    setSwitching(true);
    setError(null);
    try {
      await switchSessionDatabase(session.sessionId, dbName);
      onClose();
      await loadSessionMetadata(session.sessionId, true);
      pushToast({
        kind: "success",
        title: `Switched "${conn.name}" to database "${dbName}"`,
      });
    } catch (err) {
      setError(errorText(err));
      setSwitching(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5 text-xs">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
        <Input
          autoFocus
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter databases..."
          aria-label="Filter databases"
          className="pl-7"
        />
      </div>

      <div className="flex items-center justify-between text-[11px] text-muted">
        <span>
          Current: <strong className="text-foreground">{currentDb || "(default)"}</strong>
        </span>
        <div className="flex items-center gap-2">
          <span>{matches.length} database(s)</span>
          {canCreateDb && (
            <Button
              variant="outline"
              size="xs"
              disabled={switching || creating}
              onClick={() => setNewDbOpen((v) => !v)}
            >
              <Plus className="h-3 w-3" /> New DB
            </Button>
          )}
        </div>
      </div>

      {newDbOpen && canCreateDb && (
        <div className="flex items-center gap-1.5 rounded border border-border bg-surface-muted/40 p-1.5">
          <Input
            value={newDbName}
            onChange={(e) => setNewDbName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && newDbName.trim()) void handleCreateDb();
              else if (e.key === "Escape") setNewDbOpen(false);
            }}
            placeholder="New database name..."
            className="h-6 flex-1 text-xs"
          />
          <Button
            variant="primary"
            size="xs"
            disabled={creating || !newDbName.trim()}
            onClick={() => void handleCreateDb()}
          >
            {creating && <Loader2 className="h-3 w-3 animate-spin" />}
            Create
          </Button>
        </div>
      )}

      <div ref={listRef} className="h-72 overflow-y-auto rounded border border-border p-1">
        {matches.length === 0 ? (
          <div className="py-8 text-center text-muted">No matching databases.</div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const db = matches[item.index];
              const isCurrent = db.name === currentDb;
              const isSelected = db.name === selectedDb;
              return (
                <button
                  key={db.name}
                  type="button"
                  disabled={switching}
                  onClick={() => setSelectedDb(db.name)}
                  onDoubleClick={() => void applySwitch(db.name)}
                  style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                  className={cn(
                    "absolute left-0 top-0 flex w-full items-center gap-2 rounded px-2 text-left hover:bg-surface-muted",
                    isSelected && "bg-primary/15 font-medium text-foreground",
                  )}
                >
                  <Database
                    className={cn(
                      "h-3.5 w-3.5 shrink-0",
                      isCurrent ? "text-success" : "text-muted",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate" title={db.name}>
                    {db.name}
                  </span>
                  {isCurrent && (
                    <Badge variant="dev" className="text-[9px]">
                      active
                    </Badge>
                  )}
                  {isSelected && !isCurrent && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {error && <p className="text-danger">{error}</p>}

      <div className="flex justify-end gap-2 pt-1">
        <Button variant="outline" onClick={onClose} disabled={switching}>
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={() => void applySwitch(selectedDb)}
          disabled={switching || !selectedDb}
        >
          {switching && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {selectedDb === currentDb ? "Keep Current" : "Switch Database"}
        </Button>
      </div>
    </div>
  );
}
