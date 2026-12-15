import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { AlertCircle, Filter, HelpCircle, X } from "lucide-react";
import { useMemo } from "react";
import type { ColumnFilter, ColumnMeta } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { Button, Input } from "../ui/primitives";

interface FilterBarProps {
  columns: ColumnMeta[];
  filters: ColumnFilter[];
  onChange: (filters: ColumnFilter[]) => void;
  onApply: () => void;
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

export function FilterBar({ columns, filters, onChange, onApply }: FilterBarProps) {
  const filterMap = useMemo(
    () => new Map(filters.map((f) => [f.column, f.expression])),
    [filters],
  );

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

  const updateFilter = (column: string, expression: string) => {
    const next = filters.filter((f) => f.column !== column);
    if (expression.trim() !== "") {
      next.push({ column, expression });
    }
    onChange(next);
  };

  const tryApply = () => {
    // U-24: Never apply malformed filters
    if (hasErrors) return;
    onApply();
  };

  return (
    <div className="border-b border-border bg-surface">
      <div className="flex items-center gap-2 overflow-x-auto px-2.5 py-1.5">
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
              <DropdownMenu.Content className="z-50 min-w-52 rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
                  Filter Syntax (applies to first column)
                </div>
                {SYNTAX_TEMPLATES.map((item) => (
                  <DropdownMenu.Item
                    key={item.label}
                    onSelect={() => {
                      const targetCol = columns[0]?.name;
                      if (targetCol) updateFilter(targetCol, item.template);
                    }}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 font-mono text-[11px] hover:bg-surface-muted focus:outline-none"
                  >
                    <span className="font-sans text-foreground">{item.label}</span>
                    <code className="text-primary">{item.template}</code>
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        <div className="flex flex-1 items-center gap-1.5 overflow-x-auto">
          {columns.slice(0, 12).map((col) => {
            const val = filterMap.get(col.name) ?? "";
            const err = errorsByCol.get(col.name);
            return (
              <div key={col.name} className="relative flex w-36 shrink-0 items-center">
                <Input
                  value={val}
                  onChange={(e) => updateFilter(col.name, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") tryApply();
                  }}
                  aria-label={`Filter column ${col.name}`}
                  aria-invalid={Boolean(err)}
                  title={err ? `Error at char ${err.position}: ${err.message}` : `Filter ${col.name}`}
                  placeholder={`${col.name} (=, ~, >)`}
                  className={cn(
                    "h-6 pr-5 font-mono text-[11px]",
                    err && "border-danger bg-danger/10 text-danger focus:border-danger focus:ring-danger/40",
                  )}
                />
                {val && (
                  <button
                    type="button"
                    aria-label={`Clear filter for ${col.name}`}
                    onClick={() => updateFilter(col.name, "")}
                    className="absolute right-1 text-muted hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {filters.length > 0 && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                onChange([]);
                setTimeout(onApply, 0);
              }}
            >
              Clear ({filters.length})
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

      {/* Inline filter validation error banner (U-24) */}
      {firstErrorEntry && (
        <div
          role="alert"
          className="flex items-center gap-1.5 border-t border-danger/30 bg-danger/10 px-3 py-1 text-[11px] text-danger"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>
            Filter error on <strong className="font-mono">{firstErrorEntry[0]}</strong> (pos{" "}
            {firstErrorEntry[1].position}): {firstErrorEntry[1].message}
          </span>
        </div>
      )}
    </div>
  );
}
