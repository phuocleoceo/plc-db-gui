import { create } from "zustand";
import type {
  ConnectionConfig,
  CopyFormat,
  DangerWarning,
  EnvironmentTag,
} from "../lib/bindings";
import {
  applyWebviewZoom,
  clampUiZoom,
  DEFAULT_UI_ZOOM,
  MAX_UI_ZOOM,
  MIN_UI_ZOOM,
  UI_ZOOM_STEP,
} from "../lib/zoom";

export { clampUiZoom, DEFAULT_UI_ZOOM, MAX_UI_ZOOM, MIN_UI_ZOOM, UI_ZOOM_STEP };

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
  /** The dialog was dismissed without confirming. */
  onCancel?: () => void;
}

export interface ToastItem {
  id: string;
  kind: "info" | "success" | "warning" | "error";
  title: string;
  detail?: string;
  createdAt: number;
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
  theme?: ThemeMode;
  density?: DensityMode;
  defaultCopyFormat?: CopyFormat;
  dontAskAgain?: Record<string, boolean>;
  uiZoom?: number;
  sidebarCollapsed?: boolean;
}

function loadPersistedPrefs(): PersistedUiPrefs {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as PersistedUiPrefs;
  } catch {
    return {};
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersistPrefs(prefs: PersistedUiPrefs) {
  if (typeof window === "undefined") return;
  if (persistTimer) clearTimeout(persistTimer);
  // U-14: Debounce localStorage writes rather than writing synchronously on every UI event
  persistTimer = setTimeout(() => {
    try {
      window.localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage quota errors
    }
  }, 300);
}

const initialPrefs = loadPersistedPrefs();

function snapshotPrefs(state: {
  theme: ThemeMode;
  density: DensityMode;
  defaultCopyFormat: CopyFormat;
  dontAskAgain: Record<string, boolean>;
  uiZoom: number;
  sidebarCollapsed: boolean;
}): PersistedUiPrefs {
  return {
    theme: state.theme,
    density: state.density,
    defaultCopyFormat: state.defaultCopyFormat,
    dontAskAgain: state.dontAskAgain,
    uiZoom: state.uiZoom,
    sidebarCollapsed: state.sidebarCollapsed,
  };
}

interface UiState {
  theme: ThemeMode;
  density: DensityMode;
  defaultCopyFormat: CopyFormat;
  uiZoom: number;
  sidebarCollapsed: boolean;
  commandPaletteOpen: boolean;
  shortcutsOpen: boolean;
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
  setUiZoom: (zoom: number, opts?: { persist?: boolean }) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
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
  pushToast: (toast: Omit<ToastItem, "id" | "createdAt">) => string;
  dismissToast: (id: string) => void;
  setStatusMessage: (msg: string) => void;
}

let toastCounter = 1;

export const useUiStore = create<UiState>((set, get) => ({
  theme:
    initialPrefs.theme === "light" ||
    initialPrefs.theme === "dark" ||
    initialPrefs.theme === "system"
      ? initialPrefs.theme
      : "system",
  density: initialPrefs.density ?? "compact",
  defaultCopyFormat: initialPrefs.defaultCopyFormat ?? "tsv",
  uiZoom: typeof initialPrefs.uiZoom === "number" ? clampUiZoom(initialPrefs.uiZoom) : DEFAULT_UI_ZOOM,
  sidebarCollapsed: Boolean(initialPrefs.sidebarCollapsed),
  commandPaletteOpen: false,
  shortcutsOpen: false,
  connectionModalOpen: false,
  editingConnection: null,
  importExportTarget: null,
  dangerConfirm: null,
  dontAskAgain: initialPrefs.dontAskAgain ?? {},
  closeTabPrompt: null,
  toasts: [],
  statusMessage: "Ready",

  setTheme: (theme) => {
    set({ theme });
    schedulePersistPrefs(snapshotPrefs({ ...get(), theme }));
  },

  setDensity: (density) => {
    set({ density });
    schedulePersistPrefs(snapshotPrefs({ ...get(), density }));
  },

  setDefaultCopyFormat: (defaultCopyFormat) => {
    set({ defaultCopyFormat });
    schedulePersistPrefs(snapshotPrefs({ ...get(), defaultCopyFormat }));
  },

  setUiZoom: (zoom, opts) => {
    const clamped = clampUiZoom(zoom);
    set({ uiZoom: clamped });
    void applyWebviewZoom(clamped);
    if (opts?.persist !== false) {
      schedulePersistPrefs(snapshotPrefs({ ...get(), uiZoom: clamped }));
    }
  },

  zoomIn: () => {
    get().setUiZoom(get().uiZoom + UI_ZOOM_STEP);
  },

  zoomOut: () => {
    get().setUiZoom(get().uiZoom - UI_ZOOM_STEP);
  },

  resetZoom: () => {
    get().setUiZoom(DEFAULT_UI_ZOOM);
  },

  toggleSidebar: () => {
    const next = !get().sidebarCollapsed;
    set({ sidebarCollapsed: next });
    schedulePersistPrefs(snapshotPrefs({ ...get(), sidebarCollapsed: next }));
  },

  setSidebarCollapsed: (sidebarCollapsed) => {
    set({ sidebarCollapsed });
    schedulePersistPrefs(snapshotPrefs({ ...get(), sidebarCollapsed }));
  },

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setShortcutsOpen: (open) => set({ shortcutsOpen: open }),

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
    schedulePersistPrefs(snapshotPrefs({ ...get(), dontAskAgain: next }));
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
      toasts: [...state.toasts.slice(-4), { ...toast, id, createdAt: Date.now() }],
    }));
    return id;
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    })),

  setStatusMessage: (statusMessage) => set({ statusMessage }),
}));
