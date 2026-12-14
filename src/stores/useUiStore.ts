import { create } from "zustand";
import type { ConnectionConfig, DangerWarning } from "../lib/bindings";

export type ThemeMode = "system" | "light" | "dark";

export interface ImportExportModalTarget {
  mode: "export" | "import" | "sqlFile";
  sessionId: string;
  schema?: string | null;
  table?: string | null;
  customSql?: string | null;
}

export interface DangerConfirmRequest {
  title: string;
  warnings: DangerWarning[];
  onConfirm: () => void;
}

interface UiState {
  theme: ThemeMode;
  commandPaletteOpen: boolean;
  connectionModalOpen: boolean;
  editingConnection: ConnectionConfig | null;
  importExportTarget: ImportExportModalTarget | null;
  dangerConfirm: DangerConfirmRequest | null;
  statusMessage: string;

  setTheme: (theme: ThemeMode) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  openConnectionModal: (editing?: ConnectionConfig | null) => void;
  closeConnectionModal: () => void;
  openImportExportModal: (target: ImportExportModalTarget) => void;
  closeImportExportModal: () => void;
  requestDangerConfirm: (req: DangerConfirmRequest) => void;
  closeDangerConfirm: () => void;
  setStatusMessage: (msg: string) => void;
}

export const useUiStore = create<UiState>((set) => ({
  theme: "system",
  commandPaletteOpen: false,
  connectionModalOpen: false,
  editingConnection: null,
  importExportTarget: null,
  dangerConfirm: null,
  statusMessage: "Ready",

  setTheme: (theme) => set({ theme }),
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  openConnectionModal: (editing = null) =>
    set({ connectionModalOpen: true, editingConnection: editing }),
  closeConnectionModal: () => set({ connectionModalOpen: false, editingConnection: null }),
  openImportExportModal: (target) => set({ importExportTarget: target }),
  closeImportExportModal: () => set({ importExportTarget: null }),
  requestDangerConfirm: (req) => set({ dangerConfirm: req }),
  closeDangerConfirm: () => set({ dangerConfirm: null }),
  setStatusMessage: (statusMessage) => set({ statusMessage }),
}));
