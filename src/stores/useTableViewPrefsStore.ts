import { create } from "zustand";
import type { ColumnFilter, ColumnSort } from "../lib/bindings";

export interface SavedFilterPreset {
  id: string;
  name: string;
  filters: ColumnFilter[];
  rawWhere: string;
}

export interface TableViewPrefs {
  columnWidths?: Record<string, number>;
  hiddenColumns?: string[];
  pinnedColumns?: string[];
  defaultSorts?: ColumnSort[];
  filterPresets?: SavedFilterPreset[];
}

const STORAGE_KEY = "plc-db-gui:table-view-prefs";
const MAX_ENTRIES = 120;

function loadAll(): Record<string, TableViewPrefs> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, TableViewPrefs>;
  } catch {
    return {};
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave(map: Record<string, TableViewPrefs>) {
  if (typeof window === "undefined") return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      const keys = Object.keys(map);
      const trimmed: Record<string, TableViewPrefs> = {};
      for (const k of keys.slice(-MAX_ENTRIES)) {
        trimmed[k] = map[k];
      }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // ignore storage quota errors
    }
  }, 300);
}

export function tablePrefsKey(
  connectionId: string,
  schema: string | null | undefined,
  table: string,
): string {
  return `${connectionId}:${schema ?? ""}:${table}`;
}

interface TableViewPrefsState {
  byTable: Record<string, TableViewPrefs>;
  updatePrefs: (key: string, partial: Partial<TableViewPrefs>) => void;
  addFilterPreset: (key: string, preset: Omit<SavedFilterPreset, "id">) => void;
  deleteFilterPreset: (key: string, presetId: string) => void;
}

export const useTableViewPrefsStore = create<TableViewPrefsState>((set, get) => ({
  byTable: loadAll(),

  updatePrefs: (key, partial) => {
    const prev = get().byTable;
    const next: Record<string, TableViewPrefs> = {
      ...prev,
      [key]: { ...(prev[key] ?? {}), ...partial },
    };
    set({ byTable: next });
    scheduleSave(next);
  },

  addFilterPreset: (key, preset) => {
    const prev = get().byTable;
    const current = prev[key] ?? {};
    const nextPresets: SavedFilterPreset[] = [
      ...(current.filterPresets ?? []),
      { ...preset, id: `preset-${Date.now()}` },
    ];
    const next = {
      ...prev,
      [key]: { ...current, filterPresets: nextPresets },
    };
    set({ byTable: next });
    scheduleSave(next);
  },

  deleteFilterPreset: (key, presetId) => {
    const prev = get().byTable;
    const current = prev[key];
    if (!current?.filterPresets) return;
    const next = {
      ...prev,
      [key]: {
        ...current,
        filterPresets: current.filterPresets.filter((p) => p.id !== presetId),
      },
    };
    set({ byTable: next });
    scheduleSave(next);
  },
}));
