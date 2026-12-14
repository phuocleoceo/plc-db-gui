import { Filter, X } from "lucide-react";
import type { ColumnFilter, ColumnMeta } from "../../lib/bindings";
import { Button, Input } from "../ui/primitives";

interface FilterBarProps {
  columns: ColumnMeta[];
  filters: ColumnFilter[];
  onChange: (filters: ColumnFilter[]) => void;
  onApply: () => void;
}

export function FilterBar({ columns, filters, onChange, onApply }: FilterBarProps) {
  const filterMap = new Map(filters.map((f) => [f.column, f.expression]));

  const updateFilter = (column: string, expression: string) => {
    const next = filters.filter((f) => f.column !== column);
    if (expression.trim() !== "") {
      next.push({ column, expression });
    }
    onChange(next);
  };

  return (
    <div className="flex items-center gap-2 overflow-x-auto border-b border-border bg-surface px-2.5 py-1.5">
      <div className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted" title="Excel-like syntax: =10, >100, ~abc, NULL, NOT NULL, IN (1,2), BETWEEN 1 AND 5">
        <Filter className="h-3.5 w-3.5" />
        Filters
      </div>

      <div className="flex flex-1 items-center gap-1.5 overflow-x-auto">
        {columns.slice(0, 12).map((col) => {
          const val = filterMap.get(col.name) ?? "";
          return (
            <div key={col.name} className="relative flex w-36 shrink-0 items-center">
              <Input
                value={val}
                onChange={(e) => updateFilter(col.name, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onApply();
                }}
                placeholder={`${col.name} (=, ~, >)`}
                className="h-6 pr-5 font-mono text-[11px]"
              />
              {val && (
                <button
                  type="button"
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
        <Button variant="primary" size="xs" onClick={onApply}>
          Apply
        </Button>
      </div>
    </div>
  );
}
