import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { AlertCircle, ChevronDown, Filter, HelpCircle, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ColumnFilter, ColumnMeta } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { Button } from "../ui/primitives";

interface FilterBarProps {
  columns: ColumnMeta[];
  filters: ColumnFilter[];
  /** Filters currently applied to the table query; used to auto-refresh when removing an active filter. */
  appliedFilters?: ColumnFilter[];
  rawWhere?: string;
  onRawWhereChange?: (next: string) => void;
  onChange: (filters: ColumnFilter[]) => void;
  onApply: (overrideFilters?: ColumnFilter[], overrideRawWhere?: string) => void;
}

interface FilterError {
  message: string;
  position: number;
}

const SYNTAX_TEMPLATES = [
  { label: "= exact value", template: "=" },
  { label: "!= not equal", template: "!=" },
  { label: "> greater than", template: ">" },
  { label: ">= greater or equal", template: ">=" },
  { label: "< less than", template: "<" },
  { label: "~ contains text", template: "~" },
  { label: "NULL", template: "NULL" },
  { label: "NOT NULL", template: "NOT NULL" },
  { label: "IN (a, b)", template: "IN (1, 2)" },
  { label: "BETWEEN a AND b", template: "BETWEEN 1 AND 10" },
];

function hasUnclosedSingleQuote(val: string): boolean {
  const v = val.trim();
  return v.startsWith("'") && (v.length < 2 || !v.endsWith("'"));
}

/**
 * Mirrors Rust `plc_db_sql::validate_filter_expression` for instant inline feedback
 * without IPC latency, blocking invalid filters from being applied (U-24).
 */
export function validateFilterClient(input: string): FilterError | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();

  for (const op of [">=", "<=", "!=", "<>", "!~", "=", ">", "<", "~", "^"]) {
    if (trimmed.startsWith(op)) {
      const rest = trimmed.slice(op.length).trim();
      if (!rest) {
        return {
          message: `Operator '${op}' requires a value`,
          position: op.length,
        };
      }
      if (hasUnclosedSingleQuote(rest)) {
        return {
          message: "Unclosed single quote (')",
          position: trimmed.lastIndexOf("'"),
        };
      }
      return null;
    }
  }

  if (
    upper === "IN" ||
    upper.startsWith("IN ") ||
    upper.startsWith("IN(") ||
    upper === "NOT IN" ||
    upper.startsWith("NOT IN ") ||
    upper.startsWith("NOT IN(")
  ) {
    const open = trimmed.indexOf("(");
    if (open < 0) {
      return { message: "Expected '(' after IN, e.g. IN (1, 2)", position: trimmed.length };
    }
    const close = trimmed.lastIndexOf(")");
    if (close < 0) {
      return { message: "Missing closing ')' for IN (...)", position: trimmed.length };
    }
    if (close <= open + 1 || !trimmed.slice(open + 1, close).trim()) {
      return { message: "IN (...) list cannot be empty", position: open + 1 };
    }
    if (trimmed.slice(close + 1).trim()) {
      return { message: "Unexpected characters after ')'", position: close + 1 };
    }
    if (trimmed.slice(open + 1, close).split(",").some(hasUnclosedSingleQuote)) {
      return {
        message: "Unclosed single quote (')",
        position: trimmed.lastIndexOf("'"),
      };
    }
    return null;
  }

  if (upper === "BETWEEN" || upper.startsWith("BETWEEN ")) {
    const rest = trimmed.slice("BETWEEN".length).trim();
    if (!rest) {
      return { message: "Expected range: BETWEEN 10 AND 20", position: "BETWEEN".length };
    }
    const restUpper = rest.toUpperCase();
    const andIdx = restUpper.indexOf(" AND ");
    if (andIdx < 0) {
      return { message: "BETWEEN requires 'AND <upper>'", position: trimmed.length };
    }
    const low = rest.slice(0, andIdx).trim();
    const high = rest.slice(andIdx + 5).trim();
    if (!low || !high) {
      return { message: "BETWEEN requires both lower and upper bounds", position: trimmed.length };
    }
    if (hasUnclosedSingleQuote(low) || hasUnclosedSingleQuote(high)) {
      return {
        message: "Unclosed single quote (')",
        position: trimmed.lastIndexOf("'"),
      };
    }
    return null;
  }

  if (hasUnclosedSingleQuote(trimmed)) {
    return {
      message: "Unclosed single quote (')",
      position: trimmed.lastIndexOf("'"),
    };
  }

  return null;
}

function hasValidationErrors(list: ColumnFilter[]): boolean {
  return list.some((f) => validateFilterClient(f.expression) !== null);
}

export function FilterBar({
  columns,
  filters,
  appliedFilters,
  rawWhere = "",
  onRawWhereChange,
  onChange,
  onApply,
}: FilterBarProps) {
  const [showRawWhere, setShowRawWhere] = useState(() => rawWhere.trim().length > 0);
  // Tracks columns explicitly added via the select box (including ones whose input is still empty)
  const [selectedColumns, setSelectedColumns] = useState<string[]>(() =>
    filters.map((f) => f.column),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState("");
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [focusedColumn, setFocusedColumn] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const pendingFocusColRef = useRef<string | null>(null);

  const columnByName = useMemo(() => new Map(columns.map((c) => [c.name, c])), [columns]);

  const filterMap = useMemo(
    () => new Map(filters.map((f) => [f.column, f.expression])),
    [filters],
  );

  // Merge explicitly selected columns with any externally set filters (e.g. FK jump)
  const displayedColumns = useMemo(() => {
    const seen = new Set<string>();
    const list: ColumnMeta[] = [];
    for (const name of selectedColumns) {
      const col = columnByName.get(name);
      if (col && !seen.has(name)) {
        seen.add(name);
        list.push(col);
      }
    }
    for (const f of filters) {
      const col = columnByName.get(f.column);
      if (col && !seen.has(f.column)) {
        seen.add(f.column);
        list.push(col);
      }
    }
    return list;
  }, [selectedColumns, filters, columnByName]);

  const displayedNameSet = useMemo(
    () => new Set(displayedColumns.map((c) => c.name)),
    [displayedColumns],
  );

  const availableColumns = useMemo(
    () => columns.filter((c) => !displayedNameSet.has(c.name)),
    [columns, displayedNameSet],
  );

  const filteredAvailableColumns = useMemo(() => {
    const needle = pickerSearch.trim().toLowerCase();
    if (!needle) return availableColumns;
    return availableColumns.filter(
      (c) =>
        c.name.toLowerCase().includes(needle) || c.dataType.toLowerCase().includes(needle),
    );
  }, [availableColumns, pickerSearch]);

  const errorsByCol = useMemo(() => {
    const map = new Map<string, FilterError>();
    for (const f of filters) {
      const err = validateFilterClient(f.expression);
      if (err) map.set(f.column, err);
    }
    return map;
  }, [filters]);

  const hasErrors = errorsByCol.size > 0;
  const firstErrorEntry = useMemo(() => {
    const first = errorsByCol.entries().next();
    return first.done ? null : first.value;
  }, [errorsByCol]);

  // Focus newly added column filter input after render
  useEffect(() => {
    const target = pendingFocusColRef.current;
    if (!target) return;
    const input = inputRefs.current.get(target);
    if (input) {
      pendingFocusColRef.current = null;
      input.focus();
    }
  }, [displayedColumns]);

  // Position & lifecycle for the portal column select dropdown
  const updateMenuPosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = Math.max(rect.width, 224);
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    setMenuPos({
      top: rect.bottom + 4,
      left: Math.min(rect.left, maxLeft),
      width,
    });
  }, []);

  useEffect(() => {
    if (!pickerOpen) return;
    updateMenuPosition();
    setHighlightedIdx(0);
    const raf = requestAnimationFrame(() => searchInputRef.current?.focus());

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setPickerOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPickerOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [pickerOpen, updateMenuPosition]);

  useEffect(() => {
    setHighlightedIdx(0);
  }, [pickerSearch]);

  const updateFilter = (column: string, expression: string) => {
    setSelectedColumns((prev) => (prev.includes(column) ? prev : [...prev, column]));
    const next = filters.filter((f) => f.column !== column);
    if (expression.trim() !== "") {
      next.push({ column, expression });
    }
    onChange(next);
  };

  const addColumnFilter = (columnName: string) => {
    setSelectedColumns((prev) => (prev.includes(columnName) ? prev : [...prev, columnName]));
    setPickerOpen(false);
    setPickerSearch("");
    setFocusedColumn(columnName);
    pendingFocusColRef.current = columnName;
  };

  const removeColumnFilter = (columnName: string) => {
    setSelectedColumns((prev) => prev.filter((c) => c !== columnName));
    if (focusedColumn === columnName) setFocusedColumn(null);
    const nextFilters = filters.filter((f) => f.column !== columnName);
    onChange(nextFilters);

    const wasApplied = appliedFilters
      ? appliedFilters.some((f) => f.column === columnName && f.expression.trim() !== "")
      : filters.some((f) => f.column === columnName && f.expression.trim() !== "");
    if (wasApplied && !hasValidationErrors(nextFilters)) {
      onApply(nextFilters);
    }
  };

  const clearAllFilters = () => {
    const hadApplied =
      (appliedFilters
        ? appliedFilters.some((f) => f.expression.trim() !== "")
        : filters.some((f) => f.expression.trim() !== "")) || rawWhere.trim().length > 0;
    setSelectedColumns([]);
    setFocusedColumn(null);
    onChange([]);
    onRawWhereChange?.("");
    if (hadApplied) {
      onApply([], "");
    }
  };

  const tryApply = () => {
    // U-24: Never apply malformed filters
    if (hasErrors) return;
    onApply(filters, rawWhere);
  };

  const applySyntaxTemplate = (template: string) => {
    const targetCol =
      (focusedColumn && displayedNameSet.has(focusedColumn) ? focusedColumn : null) ??
      displayedColumns[displayedColumns.length - 1]?.name ??
      columns[0]?.name;
    if (!targetCol) return;
    if (!displayedNameSet.has(targetCol)) {
      setSelectedColumns((prev) => (prev.includes(targetCol) ? prev : [...prev, targetCol]));
    }
    updateFilter(targetCol, template);
    setFocusedColumn(targetCol);
    pendingFocusColRef.current = targetCol;
  };

  const activeFilterCount = filters.length + (rawWhere.trim() ? 1 : 0);
  const hasAnyRendered = displayedColumns.length > 0 || activeFilterCount > 0;

  return (
    <div className="border-b border-border bg-surface">
      <div className="flex flex-wrap items-center gap-2 px-2.5 py-1.5">
        <div className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted">
          <Filter className="h-3.5 w-3.5" />
          <span>Filters</span>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                aria-label="Filter syntax guide"
                title="Filter syntax templates"
                className="rounded p-0.5 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <HelpCircle className="h-3.5 w-3.5" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="z-50 min-w-52 rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
                  Filter Syntax (click to insert)
                </div>
                {SYNTAX_TEMPLATES.map((item) => (
                  <DropdownMenu.Item
                    key={item.label}
                    onSelect={() => applySyntaxTemplate(item.template)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-[11px] hover:bg-surface-muted focus:outline-none"
                  >
                    <span className="font-sans text-foreground">{item.label}</span>
                    <code className="text-primary">{item.template}</code>
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {/* Column Select Box (supports all table columns with search) */}
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          aria-expanded={pickerOpen}
          aria-haspopup="listbox"
          aria-label="Select column to filter"
          disabled={availableColumns.length === 0}
          onClick={() => {
            setPickerOpen((open) => !open);
            setPickerSearch("");
          }}
          className={cn(
            "inline-flex h-6 min-w-44 max-w-56 shrink-0 items-center justify-between gap-1.5 rounded border border-border bg-input px-2 text-left text-[11px] transition-colors",
            "hover:border-muted/60 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/40",
            "disabled:cursor-not-allowed disabled:opacity-50",
            availableColumns.length > 0 ? "cursor-pointer text-foreground" : "text-muted",
          )}
        >
          <span className="truncate text-muted">
            {availableColumns.length === 0
              ? "All columns selected"
              : `Select column (${availableColumns.length})...`}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
        </button>

        {pickerOpen &&
          menuPos &&
          createPortal(
            <div
              ref={menuRef}
              style={{
                position: "fixed",
                top: menuPos.top,
                left: menuPos.left,
                width: menuPos.width,
              }}
              className="z-[60] flex flex-col overflow-hidden rounded-md border border-border bg-surface text-xs text-foreground shadow-xl"
            >
              <div className="relative border-b border-border p-1.5">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
                <input
                  ref={searchInputRef}
                  value={pickerSearch}
                  onChange={(e) => setPickerSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setHighlightedIdx((i) =>
                        filteredAvailableColumns.length === 0
                          ? 0
                          : (i + 1) % filteredAvailableColumns.length,
                      );
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setHighlightedIdx((i) =>
                        filteredAvailableColumns.length === 0
                          ? 0
                          : (i - 1 + filteredAvailableColumns.length) %
                            filteredAvailableColumns.length,
                      );
                    } else if (e.key === "Enter") {
                      e.preventDefault();
                      const picked = filteredAvailableColumns[highlightedIdx];
                      if (picked) addColumnFilter(picked.name);
                    }
                  }}
                  aria-label="Search filter columns"
                  placeholder="Search columns..."
                  className="h-6 w-full rounded border border-border bg-input pl-6 pr-2 text-[11px] text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/40"
                />
              </div>
              <div role="listbox" className="max-h-64 overflow-y-auto p-1">
                {filteredAvailableColumns.length === 0 ? (
                  <div className="px-2 py-3 text-center text-[11px] text-muted">
                    No matching columns
                  </div>
                ) : (
                  filteredAvailableColumns.map((col, idx) => (
                    <button
                      key={col.name}
                      type="button"
                      role="option"
                      aria-selected={idx === highlightedIdx}
                      onMouseEnter={() => setHighlightedIdx(idx)}
                      onClick={() => addColumnFilter(col.name)}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-left text-[11px] transition-colors",
                        idx === highlightedIdx
                          ? "bg-surface-muted text-foreground"
                          : "text-foreground hover:bg-surface-muted",
                      )}
                    >
                      <span className="truncate font-medium" title={col.name}>
                        {col.name}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted">
                        {col.isPrimaryKey ? `PK · ${col.dataType}` : col.dataType}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>,
            document.body,
          )}

        {/* Active Column Filter Inputs */}
        {displayedColumns.length > 0 && (
          <div className="flex flex-1 flex-wrap items-center gap-1.5">
            {displayedColumns.map((col) => {
              const val = filterMap.get(col.name) ?? "";
              const err = errorsByCol.get(col.name);
              return (
                <div
                  key={col.name}
                  className={cn(
                    "flex h-6 items-center overflow-hidden rounded border bg-input transition-colors focus-within:ring-1",
                    err
                      ? "border-danger bg-danger/10 focus-within:border-danger focus-within:ring-danger/40"
                      : "border-border hover:border-muted/60 focus-within:border-primary focus-within:ring-primary/40",
                  )}
                >
                  <span
                    title={`${col.name} (${col.dataType})`}
                    className={cn(
                      "flex h-full max-w-36 shrink-0 items-center border-r px-1.5 text-[11px] font-medium",
                      err
                        ? "border-danger/40 bg-danger/15 text-danger"
                        : "border-border bg-surface-muted/80 text-foreground",
                    )}
                  >
                    <span className="truncate">{col.name}</span>
                  </span>
                  <input
                    ref={(el) => {
                      if (el) inputRefs.current.set(col.name, el);
                      else inputRefs.current.delete(col.name);
                    }}
                    value={val}
                    onFocus={() => setFocusedColumn(col.name)}
                    onChange={(e) => updateFilter(col.name, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") tryApply();
                    }}
                    aria-label={`Filter column ${col.name}`}
                    aria-invalid={Boolean(err)}
                    title={
                      err
                        ? `Error at char ${err.position}: ${err.message}`
                        : `Filter ${col.name} (=, ~, >, NULL, IN, BETWEEN)`
                    }
                    placeholder="=, ~, >, NULL..."
                    className={cn(
                      "h-full w-32 bg-transparent px-1.5 text-[11px] text-foreground placeholder:text-muted focus:outline-none",
                      err && "text-danger",
                    )}
                  />
                  <button
                    type="button"
                    aria-label={`Remove filter for ${col.name}`}
                    title={`Remove ${col.name} filter`}
                    onClick={() => removeColumnFilter(col.name)}
                    className="flex h-full shrink-0 cursor-pointer items-center px-1 text-muted hover:bg-surface-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {onRawWhereChange && (
            <Button
              variant={showRawWhere || rawWhere.trim() ? "outline" : "ghost"}
              size="xs"
              onClick={() => setShowRawWhere((v) => !v)}
              title="Toggle custom SQL WHERE expression (supports OR, parentheses, functions)"
            >
              WHERE…
            </Button>
          )}
          {hasAnyRendered && (
            <Button variant="ghost" size="xs" onClick={clearAllFilters}>
              Clear{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
            </Button>
          )}
          <Button
            variant="primary"
            size="xs"
            disabled={hasErrors}
            onClick={tryApply}
            title={hasErrors ? "Fix filter syntax errors before applying" : "Apply filters"}
          >
            Apply
          </Button>
        </div>
      </div>

      {/* Optional Raw SQL WHERE clause (supports OR / complex expressions) */}
      {onRawWhereChange && (showRawWhere || rawWhere.trim().length > 0) && (
        <div className="flex items-center gap-2 border-t border-border/60 bg-background/50 px-2.5 py-1">
          <span className="shrink-0 font-mono text-[10px] font-semibold uppercase text-primary">
            WHERE
          </span>
          <input
            value={rawWhere}
            onChange={(e) => onRawWhereChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") tryApply();
            }}
            placeholder="Custom SQL condition (e.g. status = 'active' OR priority > 3)"
            aria-label="Custom SQL WHERE clause"
            className="h-6 flex-1 rounded border border-border bg-input px-2 font-mono text-[11px] text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/40"
          />
          {rawWhere.trim() && (
            <button
              type="button"
              onClick={() => {
                onRawWhereChange("");
                onApply(filters, "");
              }}
              aria-label="Clear custom WHERE clause"
              className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      {/* Inline filter validation error banner (U-24) */}
      {firstErrorEntry && (
        <div
          role="alert"
          className="flex items-center gap-1.5 border-t border-danger/30 bg-danger/10 px-3 py-1 text-[11px] text-danger"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>
            Filter error on <strong>{firstErrorEntry[0]}</strong> (pos{" "}
            {firstErrorEntry[1].position}): {firstErrorEntry[1].message}
          </span>
        </div>
      )}
    </div>
  );
}
