import { useVirtualizer } from "@tanstack/react-virtual";
import { Loader2, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ActiveSessionInfo, ConnectionConfig, SchemaInfo } from "../../lib/bindings";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { Button, Input, ModalDialog } from "../ui/primitives";

export interface SchemaPickerTarget {
  conn: ConnectionConfig;
  session: ActiveSessionInfo;
}

const ROW_HEIGHT = 26;
const NO_SCHEMAS: SchemaInfo[] = [];

/** What the engine calls the level under a connection. */
export function schemaNoun(conn: ConnectionConfig, plural = false): string {
  if (conn.engine === "mongoDb") return plural ? "Databases" : "Database";
  return plural ? "Schemas" : "Schema";
}

/**
 * Chooses the schemas of a connection shown in the Object Tree and offered by
 * autocomplete and the command palette. Saved with the connection.
 */
export function SchemaPickerModal({
  target,
  onClose,
}: {
  target: SchemaPickerTarget | null;
  onClose: () => void;
}) {
  return (
    <ModalDialog
      open={target !== null}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
      title={target ? `${schemaNoun(target.conn, true)}: ${target.conn.name}` : "Schemas"}
      description="Only the checked items appear in the explorer and autocomplete."
      className="max-w-md"
    >
      {target && <SchemaPickerBody key={target.conn.id} target={target} onClose={onClose} />}
    </ModalDialog>
  );
}

function SchemaPickerBody({
  target,
  onClose,
}: {
  target: SchemaPickerTarget;
  onClose: () => void;
}) {
  const { conn, session } = target;
  const noun = schemaNoun(conn).toLowerCase();
  const nouns = schemaNoun(conn, true).toLowerCase();
  const schemas = useSchemaStore((s) => s.bySession[session.sessionId]?.schemas ?? NO_SCHEMAS);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const saveConnection = useConnectionStore((s) => s.saveConnection);

  const [showAll, setShowAll] = useState(!conn.visibleSchemas?.length);
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(conn.visibleSchemas ?? []),
  );
  const [filter, setFilter] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const names = useMemo(() => schemas.map((s) => s.name), [schemas]);
  const matches = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? names.filter((n) => n.toLowerCase().includes(needle)) : names;
  }, [names, filter]);
  const chosen = useMemo(() => names.filter((n) => selected.has(n)), [names, selected]);

  const virtualizer = useVirtualizer({
    count: matches.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });

  /** Checks or unchecks schemas, starting from every schema while "all" is on. */
  const setChecked = (changed: string[], checked: boolean) => {
    const next = new Set(showAll ? names : selected);
    for (const name of changed) {
      if (checked) next.add(name);
      else next.delete(name);
    }
    setSelected(next);
    setShowAll(false);
  };

  const handleApply = async () => {
    setSaving(true);
    setError(null);
    try {
      // The stored connection may be newer than the one the dialog was opened with.
      const latest =
        useConnectionStore.getState().connections.find((c) => c.id === conn.id) ?? conn;
      await saveConnection({ ...latest, visibleSchemas: showAll ? null : chosen });
    } catch (err) {
      setError(
        typeof err === "object" && err && "message" in err ? String(err.message) : String(err),
      );
      setSaving(false);
      return;
    }
    onClose();
    void loadSessionMetadata(session.sessionId);
  };

  return (
    <div className="flex flex-col gap-2 text-xs">
      <label className="flex items-center gap-2 font-medium">
        <input
          type="checkbox"
          checked={showAll}
          onChange={(e) => {
            setShowAll(e.target.checked);
            if (!e.target.checked) setSelected(new Set());
          }}
        />
        All {nouns} (including ones created later)
      </label>

      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={`Filter ${nouns}...`}
          aria-label={`Filter ${nouns}`}
          className="pl-7"
        />
      </div>

      <div className="flex items-center gap-1.5">
        <Button
          variant="outline"
          size="xs"
          disabled={matches.length === 0}
          onClick={() => setChecked(matches, true)}
        >
          Check {filter.trim() ? "matching" : "all"}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={matches.length === 0}
          onClick={() => setChecked(matches, false)}
        >
          Uncheck {filter.trim() ? "matching" : "all"}
        </Button>
        <span className="ml-auto text-muted">
          {showAll ? names.length : chosen.length} of {names.length} shown
        </span>
      </div>

      <div ref={listRef} className="h-72 overflow-y-auto rounded border border-border p-1">
        {matches.length === 0 ? (
          <div className="py-8 text-center text-muted">No matching {nouns}.</div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const name = matches[item.index];
              const checked = showAll || selected.has(name);
              return (
                <label
                  key={name}
                  className="absolute left-0 top-0 flex w-full items-center gap-2 rounded px-1.5 hover:bg-surface-muted"
                  style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => setChecked([name], !checked)}
                  />
                  <span className="truncate" title={name}>
                    {name}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      {error && <p className="text-danger">{error}</p>}

      <div className="flex justify-end gap-2 pt-1">
        <Button variant="outline" onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={() => void handleApply()}
          disabled={saving || (!showAll && chosen.length === 0)}
          title={!showAll && chosen.length === 0 ? `Check at least one ${noun}` : undefined}
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Apply
        </Button>
      </div>
    </div>
  );
}
