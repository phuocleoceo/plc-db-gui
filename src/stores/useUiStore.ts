import { create } from "zustand";
import type {
  ConnectionConfig,
  CopyFormat,
  DangerWarning,
  EnvironmentTag,
} from "../lib/bindings";

export type ThemeMode = "system" | "light" | "dark";
export type DensityMode = "compact" | "comfortable";

export interface ImportExportModalTarget {
  mode: "export" | "import" | "sqlFile";
  sessionId: string;
  schema?: string | null;
  table?: string | null;
  customSql?: string | null;
}

export interface DangerConfirmRequest {
  title: string;
  description?: string;
  connectionId?: string;
  connectionName?: string;
  connectionColor?: string | null;
  databaseName?: string | null;
  environment?: EnvironmentTag;
  readOnly?: boolean;
  warnings: DangerWarning[];
  /** When set (e.g. Prod DROP/TRUNCATE), user must type this exact object name to confirm (U-20). */
  requireTypeObject?: string | null;
  /** Optional per-connection preference key (never honored on Prod or Read-Only, U-20). */
  dontAskKey?: string | null;
  confirmLabel?: string;
  onConfirm: () => void;
}

export interface ToastItem {
  id: string;
  kind: "info" | "success" | "warning" | "error";
  title: string;
  detail?: string;
}

export interface CloseTabPrompt {
  tabId: string;
  title: string;
  reason: string;
  onSave?: () => Promise<void> | void;
  onDiscard: () => void;
}

const STORAGE_PREFS_KEY = "plc-db-gui:ui-prefs";

interface PersistedUiPrefs {
  density?: DensityMode;
  defaultCopyFormat?: CopyFormat;
  dontAskAgain?: Record<string, boolean>;
}

function loadPersistedPrefs(): PersistedUiPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_PREFS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as PersistedUiPrefs;
  } catch {
    return {};
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersistPrefs(prefs: PersistedUiPrefs) {
  if (persistTimer) clearTimeout(persistTimer);
  // U-14: Debounce localStorage writes rather than writing synchronously on every UI event
  persistTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage quota errors
    }
  }, 500);
}

const initialPrefs = loadPersistedPrefs();

interface UiState {
  theme: ThemeMode;
  density: DensityMode;
  defaultCopyFormat: CopyFormat;
  commandPaletteOpen: boolean;
  connectionModalOpen: boolean;
  editingConnection: ConnectionConfig | null;
  importExportTarget: ImportExportModalTarget | null;
  dangerConfirm: DangerConfirmRequest | null;
  dontAskAgain: Record<string, boolean>;
  closeTabPrompt: CloseTabPrompt | null;
  toasts: ToastItem[];
  statusMessage: string;

  setTheme: (theme: ThemeMode) => void;
  setDensity: (density: DensityMode) => void;
  setDefaultCopyFormat: (format: CopyFormat) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  openConnectionModal: (editing?: ConnectionConfig | null) => void;
  closeConnectionModal: () => void;
  openImportExportModal: (target: ImportExportModalTarget) => void;
  closeImportExportModal: () => void;
  requestDangerConfirm: (req: DangerConfirmRequest) => void;
  closeDangerConfirm: () => void;
  markDontAskAgain: (key: string) => void;
  shouldSkipDangerConfirm: (key: string, environment?: EnvironmentTag, readOnly?: boolean) => boolean;
  requestCloseTabPrompt: (prompt: CloseTabPrompt) => void;
  closeCloseTabPrompt: () => void;
  pushToast: (toast: Omit<ToastItem, "id">) => string;
  dismissToast: (id: string) => void;
  setStatusMessage: (msg: string) => void;
}

let toastCounter = 1;

export const useUiStore = create<UiState>((set, get) => ({
  theme: "system",
  density: initialPrefs.density ?? "compact",
  defaultCopyFormat: initialPrefs.defaultCopyFormat ?? "tsv",
  commandPaletteOpen: false,
  connectionModalOpen: false,
  editingConnection: null,
  importExportTarget: null,
  dangerConfirm: null,
  dontAskAgain: initialPrefs.dontAskAgain ?? {},
  closeTabPrompt: null,
  toasts: [],
  statusMessage: "Ready",

  setTheme: (theme) => set({ theme }),

  setDensity: (density) => {
    set({ density });
    const s = get();
    schedulePersistPrefs({
      density,
      defaultCopyFormat: s.defaultCopyFormat,
      dontAskAgain: s.dontAskAgain,
    });
  },

  setDefaultCopyFormat: (defaultCopyFormat) => {
    set({ defaultCopyFormat });
    const s = get();
    schedulePersistPrefs({
      density: s.density,
      defaultCopyFormat,
      dontAskAgain: s.dontAskAgain,
    });
  },

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),

  openConnectionModal: (editing = null) =>
    set({ connectionModalOpen: true, editingConnection: editing }),
  closeConnectionModal: () => set({ connectionModalOpen: false, editingConnection: null }),

  openImportExportModal: (target) => set({ importExportTarget: target }),
  closeImportExportModal: () => set({ importExportTarget: null }),

  requestDangerConfirm: (req) => set({ dangerConfirm: req }),
  closeDangerConfirm: () => set({ dangerConfirm: null }),

  markDontAskAgain: (key) => {
    const next = { ...get().dontAskAgain, [key]: true };
    set({ dontAskAgain: next });
    const s = get();
    schedulePersistPrefs({
      density: s.density,
      defaultCopyFormat: s.defaultCopyFormat,
      dontAskAgain: next,
    });
  },

  shouldSkipDangerConfirm: (key, environment, readOnly) => {
    // U-20: Never skip confirmation on Prod or Read-Only connections
    if (environment === "prod" || readOnly) return false;
    return Boolean(get().dontAskAgain[key]);
  },

  requestCloseTabPrompt: (prompt) => set({ closeTabPrompt: prompt }),
  closeCloseTabPrompt: () => set({ closeTabPrompt: null }),

  pushToast: (toast) => {
    const id = `toast-${Date.now()}-${toastCounter++}`;
    set((state) => ({
      toasts: [...state.toasts.slice(-4), { ...toast, id }],
    }));
    // U-25: Error toasts NEVER auto-dismiss; info/success toasts auto-dismiss after 4s
    if (toast.kind !== "error") {
      setTimeout(() => {
        get().dismissToast(id);
      }, 4000);
    }
    return id;
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    })),

  setStatusMessage: (statusMessage) => set({ statusMessage }),
}));
