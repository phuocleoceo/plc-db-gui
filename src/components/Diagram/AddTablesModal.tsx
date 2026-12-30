import { Check, Eye, Loader2, Search, Table2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { makeTableId } from "../../diagram/adapter";
import type { TableKind, TableRef } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { filterVisibleSchemas, useSchemaStore } from "../../stores/useSchemaStore";
import { Badge, Button, Input, ModalDialog, Select } from "../ui/primitives";

interface CandidateTable {
  id: string;
  schema: string | null;
  name: string;
  kind: TableKind;
}

export interface AddTablesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  connectionId: string;
  existingIds: Set<string>;
  onConfirm: (tables: TableRef[]) => void;
}

const ALL_SCHEMAS = "__all__";

export function AddTablesModal({
  open,
  onOpenChange,
  sessionId,
  connectionId,
  existingIds,
  onConfirm,
}: AddTablesModalProps) {
  const [search, setSearch] = useState("");
  const [schemaFilter, setSchemaFilter] = useState<string>(ALL_SCHEMAS);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [loadingSchema, setLoadingSchema] = useState(false);

  const meta = useSchemaStore((s) => s.bySession[sessionId]);
  const loadTablesForSchema = useSchemaStore((s) => s.loadTablesForSchema);
  const conn = useConnectionStore((s) => s.connections.find((c) => c.id === connectionId));

  const visibleSchemas = useMemo(
    () => filterVisibleSchemas(meta?.schemas ?? [], conn?.visibleSchemas),
    [meta?.schemas, conn?.visibleSchemas],
  );

  // Reset transient state each time modal opens.
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSelectedIds(new Set());
  }, [open]);

  // Load tables when user selects a schema whose tables haven't been loaded yet.
  useEffect(() => {
    if (!open || schemaFilter === ALL_SCHEMAS) return;
    if (meta?.tablesBySchema[schemaFilter]) return;
    let cancelled = false;
    setLoadingSchema(true);
    void loadTablesForSchema(
      sessionId,
      null,
      schemaFilter === "default" ? null : schemaFilter,
    ).finally(() => {
      if (!cancelled) setLoadingSchema(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, schemaFilter, meta?.tablesBySchema, loadTablesForSchema, sessionId]);

  const candidates = useMemo<CandidateTable[]>(() => {
    const byId = new Map<string, CandidateTable>();

    const push = (schema: string | null | undefined, name: string, kind: TableKind) => {
      const cleanSchema = schema && schema !== "default" ? schema : null;
      const id = makeTableId(cleanSchema, name);
      if (!byId.has(id)) {
        byId.set(id, { id, schema: cleanSchema, name, kind });
      }
    };

    const tablesBySchema = meta?.tablesBySchema ?? {};
    for (const [schemaKey, list] of Object.entries(tablesBySchema)) {
      for (const t of list) {
        push(t.schema ?? (schemaKey === "default" ? null : schemaKey), t.name, t.kind);
      }
    }

    // Also include tables from the schema cache (covers schemas not yet expanded in the tree).
    for (const t of meta?.cache?.tables ?? []) {
      push(t.schema ?? null, t.name, t.kind);
    }

    return [...byId.values()].sort(
      (a, b) => (a.schema ?? "").localeCompare(b.schema ?? "") || a.name.localeCompare(b.name),
    );
  }, [meta?.tablesBySchema, meta?.cache?.tables]);

  const schemaOptions = useMemo(() => {
    const names = new Set<string>();
    for (const s of visibleSchemas) names.add(s.name);
    for (const c of candidates) {
      if (c.schema) names.add(c.schema);
    }
    return [
      { value: ALL_SCHEMAS, label: "All schemas" },
      ...[...names].sort().map((name) => ({ value: name, label: name })),
    ];
  }, [visibleSchemas, candidates]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return candidates.filter((c) => {
      if (schemaFilter !== ALL_SCHEMAS && (c.schema ?? "default") !== schemaFilter) {
        return false;
      }
      if (!needle) return true;
      const full = c.schema ? `${c.schema}.${c.name}`.toLowerCase() : c.name.toLowerCase();
      return full.includes(needle);
    });
  }, [candidates, schemaFilter, search]);

  const selectableFiltered = useMemo(
    () => filtered.filter((c) => !existingIds.has(c.id)),
    [filtered, existingIds],
  );

  const toggleItem = (id: string) => {
    if (existingIds.has(id)) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const c of selectableFiltered) next.add(c.id);
      return next;
    });
  };

  const handleSubmit = () => {
    const chosen: TableRef[] = [];
    for (const c of candidates) {
      if (selectedIds.has(c.id)) {
        chosen.push({ schema: c.schema, name: c.name });
      }
    }
    if (chosen.length > 0) {
      onConfirm(chosen);
    }
    onOpenChange(false);
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add Tables to Diagram"
      description="Select one or more tables or views to visualize. Relationships between tables in the diagram connect automatically."
      className="max-w-lg"
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted" />
            <Input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter tables by name..."
              className="pl-7"
            />
          </div>
          {schemaOptions.length > 2 && (
            <Select
              value={schemaFilter}
              onValueChange={setSchemaFilter}
              options={schemaOptions}
              aria-label="Filter by schema"
              className="w-40"
            />
          )}
        </div>

        <div className="flex items-center justify-between text-[11px] text-muted">
          <span>
            Showing {filtered.length} object{filtered.length === 1 ? "" : "s"}
            {selectedIds.size > 0 ? ` · ${selectedIds.size} selected` : ""}
          </span>
          <div className="flex items-center gap-2">
            {selectableFiltered.length > 0 && (
              <button
                type="button"
                onClick={handleSelectAllFiltered}
                className="text-primary hover:underline"
              >
                Select all ({selectableFiltered.length})
              </button>
            )}
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-muted hover:text-foreground hover:underline"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        <div className="max-h-72 overflow-y-auto rounded-md border border-border bg-background p-1">
          {loadingSchema ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              Loading tables...
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted">
              No matching tables found.
            </div>
          ) : (
            <div className="space-y-0.5">
              {filtered.map((item) => {
                const alreadyIn = existingIds.has(item.id);
                const checked = selectedIds.has(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={alreadyIn}
                    onClick={() => toggleItem(item.id)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors",
                      alreadyIn
                        ? "cursor-default opacity-55"
                        : checked
                          ? "bg-primary/12 text-foreground"
                          : "hover:bg-surface-muted text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border",
                          alreadyIn || checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-input",
                        )}
                      >
                        {(alreadyIn || checked) && <Check className="h-2.5 w-2.5" />}
                      </span>
                      {item.kind === "view" || item.kind === "materializedView" ? (
                        <Eye className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                      ) : (
                        <Table2 className="h-3.5 w-3.5 shrink-0 text-muted" />
                      )}
                      <span className="truncate font-mono">
                        {item.schema && (
                          <span className="text-muted">{item.schema}.</span>
                        )}
                        {item.name}
                      </span>
                    </span>
                    {alreadyIn && <Badge variant="default">In diagram</Badge>}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={selectedIds.size === 0}
            onClick={handleSubmit}
          >
            Add {selectedIds.size > 0 ? `${selectedIds.size} ` : ""}Table
            {selectedIds.size === 1 ? "" : "s"}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
