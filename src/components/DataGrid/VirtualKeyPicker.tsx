import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, KeyRound } from "lucide-react";
import type { ColumnMeta } from "../../lib/bindings";
import { Button } from "../ui/primitives";

interface VirtualKeyPickerProps {
  columns: ColumnMeta[];
  /** Columns currently used as the tab's virtual key (empty = none). */
  value: string[];
  disabled?: boolean;
  onChange: (columns: string[]) => void;
}

/**
 * Lets the user pick columns that identify rows of a table without a usable key
 * (UPGRADE-2 U2-09, DBeaver-style "virtual key"). Statements then match only
 * these columns — still rolled back unless exactly one row matches.
 */
export function VirtualKeyPicker({ columns, value, disabled, onChange }: VirtualKeyPickerProps) {
  const selected = new Set(value);
  const toggle = (name: string) => {
    // Keep the table's column order so the key is stable.
    const next = columns
      .map((c) => c.name)
      .filter((n) => (n === name ? !selected.has(n) : selected.has(n)));
    onChange(next);
  };

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          variant={value.length > 0 ? "outline" : "ghost"}
          size="xs"
          disabled={disabled}
          title="Pick columns that identify a row of this table (virtual key)"
        >
          <KeyRound className="h-3.5 w-3.5" />
          {value.length > 0 ? `Virtual Key (${value.length})` : "Virtual Key"}
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          className="z-50 max-h-80 min-w-56 overflow-y-auto rounded-md border border-border bg-surface p-1 text-xs shadow-lg"
        >
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
            Identify rows by
          </div>
          {columns.map((col) => (
            <DropdownMenu.CheckboxItem
              key={col.name}
              checked={selected.has(col.name)}
              onSelect={(e) => {
                e.preventDefault();
                toggle(col.name);
              }}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-surface-muted focus:bg-surface-muted focus:outline-none"
            >
              <span className="flex h-3.5 w-3.5 items-center justify-center">
                <DropdownMenu.ItemIndicator>
                  <Check className="h-3 w-3" />
                </DropdownMenu.ItemIndicator>
              </span>
              <span className="truncate">{col.name}</span>
              <span className="ml-auto pl-2 text-[10px] text-muted">{col.dataType}</span>
            </DropdownMenu.CheckboxItem>
          ))}
          {value.length > 0 && (
            <>
              <DropdownMenu.Separator className="my-1 h-px bg-border" />
              <DropdownMenu.Item
                onSelect={() => onChange([])}
                className="cursor-pointer rounded px-2 py-1 text-muted hover:bg-surface-muted focus:outline-none"
              >
                Clear virtual key
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
