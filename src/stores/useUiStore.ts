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
export type TableClickAction = "data" | "structure" | "select";
export type UiLanguage = "en" | "vi";
export type ObjectDesignerKind =
  | "view"
  | "materializedView"
  | "trigger"
  | "function"
  | "sequence"
  | "enum";

export interface SqlSnippet {
  id: string;
  trigger: string;
  label: string;
  sql: string;
  description?: string;
  engine?: string;
}

export interface AiAssistantConfig {
  enabled: boolean;
  provider: "ollama" | "openai";
  endpoint: string;
  model: string;
  apiKey: string;
}

export interface MockDataModalTarget {
  sessionId: string;
  schema: string | null;
  table: string;
}

export interface ObjectDesignerModalTarget {
  sessionId: string;
  schema: string | null;
  initialKind?: "view" | "materializedView" | "trigger" | "function" | "sequence" | "enum";
}

export interface BackupRestoreModalTarget {
  sessionId: string;
  connectionId: string;
  schema?: string | null;
}

export interface ImportExportModalTarget {
  mode: "export" | "import" | "importNewTable" | "sqlFile";
  sessionId: string;
  schema?: string | null;
  table?: string | null;
  customSql?: string | null;
}

export interface CreateTableModalTarget {
  sessionId: string;
  schema: string | null;
}

export interface SchemaDumpModalTarget {
  sessionId: string;
  schema: string | null;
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
const CURRENT_PREFS_VERSION = 2;
const DEFAULT_EDITOR_FONT_SIZE = 11;

interface PersistedUiPrefs {
  prefsVersion?: number;
  theme?: ThemeMode;
  density?: DensityMode;
  defaultCopyFormat?: CopyFormat;
  dontAskAgain?: Record<string, boolean>;
  uiZoom?: number;
  sidebarCollapsed?: boolean;
  editorFontSize?: number;
  editorTabSize?: number;
  editorWordWrap?: boolean;
  editorShowLineNumbers?: boolean;
  defaultRowLimit?: number;
  defaultPageSize?: number;
  tableClickAction?: TableClickAction;
  promptSqlParameters?: boolean;
  language?: UiLanguage;
  queryTimeoutSeconds?: number;
  aiConfig?: AiAssistantConfig;
  customSnippets?: SqlSnippet[];
  profiles?: string[];
  activeProfile?: string | null;
  profileByConnectionId?: Record<string, string>;
}

const DEFAULT_AI_CONFIG: AiAssistantConfig = {
  enabled: false,
  provider: "ollama",
  endpoint: "http://localhost:11434",
  model: "qwen2.5-coder:7b",
  apiKey: "",
};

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
  editorFontSize: number;
  editorTabSize: number;
  editorWordWrap: boolean;
  editorShowLineNumbers: boolean;
  defaultRowLimit: number;
  defaultPageSize: number;
  tableClickAction: TableClickAction;
  promptSqlParameters: boolean;
  language: UiLanguage;
  queryTimeoutSeconds: number;
  aiConfig: AiAssistantConfig;
  customSnippets: SqlSnippet[];
  profiles: string[];
  activeProfile: string | null;
  profileByConnectionId: Record<string, string>;
}): PersistedUiPrefs {
  return {
    prefsVersion: CURRENT_PREFS_VERSION,
    theme: state.theme,
    density: state.density,
    defaultCopyFormat: state.defaultCopyFormat,
    dontAskAgain: state.dontAskAgain,
    uiZoom: state.uiZoom,
    sidebarCollapsed: state.sidebarCollapsed,
    editorFontSize: state.editorFontSize,
    editorTabSize: state.editorTabSize,
    editorWordWrap: state.editorWordWrap,
    editorShowLineNumbers: state.editorShowLineNumbers,
    defaultRowLimit: state.defaultRowLimit,
    defaultPageSize: state.defaultPageSize,
    tableClickAction: state.tableClickAction,
    promptSqlParameters: state.promptSqlParameters,
    language: state.language,
    queryTimeoutSeconds: state.queryTimeoutSeconds,
    // Never persist API key to localStorage — it lives securely in OS Keychain.
    aiConfig: { ...state.aiConfig, apiKey: "" },
    customSnippets: state.customSnippets,
    profiles: state.profiles,
    activeProfile: state.activeProfile,
    profileByConnectionId: state.profileByConnectionId,
  };
}

interface UiState {
  theme: ThemeMode;
  density: DensityMode;
  defaultCopyFormat: CopyFormat;
  uiZoom: number;
  sidebarCollapsed: boolean;
  editorFontSize: number;
  editorTabSize: number;
  editorWordWrap: boolean;
  editorShowLineNumbers: boolean;
  defaultRowLimit: number;
  defaultPageSize: number;
  tableClickAction: TableClickAction;
  promptSqlParameters: boolean;
  language: UiLanguage;
  queryTimeoutSeconds: number;
  aiConfig: AiAssistantConfig;
  customSnippets: SqlSnippet[];
  profiles: string[];
  activeProfile: string | null;
  profileByConnectionId: Record<string, string>;
  commandPaletteOpen: boolean;
  shortcutsOpen: boolean;
  settingsOpen: boolean;
  schemaCompareOpen: boolean;
  globalSearchOpen: boolean;
  dataCompareOpen: boolean;
  auditLogOpen: boolean;
  createTableTarget: CreateTableModalTarget | null;
  schemaDumpTarget: SchemaDumpModalTarget | null;
  mockDataTarget: MockDataModalTarget | null;
  objectDesignerTarget: ObjectDesignerModalTarget | null;
  backupRestoreTarget: BackupRestoreModalTarget | null;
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
  setEditorFontSize: (size: number) => void;
  setEditorTabSize: (tabSize: number) => void;
  setEditorWordWrap: (wordWrap: boolean) => void;
  setEditorShowLineNumbers: (show: boolean) => void;
  setDefaultRowLimit: (limit: number) => void;
  setDefaultPageSize: (size: number) => void;
  setTableClickAction: (action: TableClickAction) => void;
  setPromptSqlParameters: (enabled: boolean) => void;
  setLanguage: (lang: UiLanguage) => void;
  setQueryTimeoutSeconds: (seconds: number) => void;
  setAiConfig: (partial: Partial<AiAssistantConfig>) => void;
  addCustomSnippet: (snippet: Omit<SqlSnippet, "id">) => void;
  deleteCustomSnippet: (id: string) => void;
  addProfile: (name: string) => void;
  deleteProfile: (name: string) => void;
  setActiveProfile: (name: string | null) => void;
  assignConnectionProfile: (connectionId: string, profile: string | null) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setSchemaCompareOpen: (open: boolean) => void;
  setGlobalSearchOpen: (open: boolean) => void;
  setDataCompareOpen: (open: boolean) => void;
  setAuditLogOpen: (open: boolean) => void;
  openCreateTableModal: (target: CreateTableModalTarget) => void;
  closeCreateTableModal: () => void;
  openSchemaDumpModal: (target: SchemaDumpModalTarget) => void;
  closeSchemaDumpModal: () => void;
  openMockDataModal: (target: MockDataModalTarget) => void;
  closeMockDataModal: () => void;
  openObjectDesignerModal: (target: ObjectDesignerModalTarget) => void;
  closeObjectDesignerModal: () => void;
  openBackupRestoreModal: (target: BackupRestoreModalTarget) => void;
  closeBackupRestoreModal: () => void;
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
  editorFontSize:
    typeof initialPrefs.editorFontSize === "number"
      ? (initialPrefs.prefsVersion ?? 1) < CURRENT_PREFS_VERSION &&
        initialPrefs.editorFontSize === 13
        ? DEFAULT_EDITOR_FONT_SIZE
        : Math.min(22, Math.max(10, initialPrefs.editorFontSize))
      : DEFAULT_EDITOR_FONT_SIZE,
  editorTabSize:
    typeof initialPrefs.editorTabSize === "number"
      ? Math.min(8, Math.max(1, initialPrefs.editorTabSize))
      : 2,
  editorWordWrap: Boolean(initialPrefs.editorWordWrap),
  editorShowLineNumbers: initialPrefs.editorShowLineNumbers !== false,
  defaultRowLimit:
    typeof initialPrefs.defaultRowLimit === "number" ? initialPrefs.defaultRowLimit : 500,
  defaultPageSize:
    typeof initialPrefs.defaultPageSize === "number" ? initialPrefs.defaultPageSize : 100,
  tableClickAction:
    initialPrefs.tableClickAction === "structure" || initialPrefs.tableClickAction === "select"
      ? initialPrefs.tableClickAction
      : "data",
  promptSqlParameters: initialPrefs.promptSqlParameters !== false,
  language: initialPrefs.language === "vi" ? "vi" : "en",
  queryTimeoutSeconds:
    typeof initialPrefs.queryTimeoutSeconds === "number" ? initialPrefs.queryTimeoutSeconds : 60,
  aiConfig: { ...DEFAULT_AI_CONFIG, ...(initialPrefs.aiConfig ?? {}) },
  customSnippets: Array.isArray(initialPrefs.customSnippets) ? initialPrefs.customSnippets : [],
  profiles: Array.isArray(initialPrefs.profiles) ? initialPrefs.profiles : [],
  activeProfile: initialPrefs.activeProfile ?? null,
  profileByConnectionId: initialPrefs.profileByConnectionId ?? {},
  commandPaletteOpen: false,
  shortcutsOpen: false,
  settingsOpen: false,
  schemaCompareOpen: false,
  globalSearchOpen: false,
  dataCompareOpen: false,
  auditLogOpen: false,
  createTableTarget: null,
  schemaDumpTarget: null,
  mockDataTarget: null,
  objectDesignerTarget: null,
  backupRestoreTarget: null,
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

  setEditorFontSize: (size) => {
    const editorFontSize = Math.min(22, Math.max(10, Math.round(size)));
    set({ editorFontSize });
    schedulePersistPrefs(snapshotPrefs({ ...get(), editorFontSize }));
  },

  setEditorTabSize: (size) => {
    const editorTabSize = Math.min(8, Math.max(1, Math.round(size)));
    set({ editorTabSize });
    schedulePersistPrefs(snapshotPrefs({ ...get(), editorTabSize }));
  },

  setEditorWordWrap: (editorWordWrap) => {
    set({ editorWordWrap });
    schedulePersistPrefs(snapshotPrefs({ ...get(), editorWordWrap }));
  },

  setEditorShowLineNumbers: (editorShowLineNumbers) => {
    set({ editorShowLineNumbers });
    schedulePersistPrefs(snapshotPrefs({ ...get(), editorShowLineNumbers }));
  },

  setDefaultRowLimit: (defaultRowLimit) => {
    set({ defaultRowLimit });
    schedulePersistPrefs(snapshotPrefs({ ...get(), defaultRowLimit }));
  },

  setDefaultPageSize: (defaultPageSize) => {
    set({ defaultPageSize });
    schedulePersistPrefs(snapshotPrefs({ ...get(), defaultPageSize }));
  },

  setTableClickAction: (tableClickAction) => {
    set({ tableClickAction });
    schedulePersistPrefs(snapshotPrefs({ ...get(), tableClickAction }));
  },

  setPromptSqlParameters: (promptSqlParameters) => {
    set({ promptSqlParameters });
    schedulePersistPrefs(snapshotPrefs({ ...get(), promptSqlParameters }));
  },

  setLanguage: (language) => {
    set({ language });
    schedulePersistPrefs(snapshotPrefs({ ...get(), language }));
  },

  setQueryTimeoutSeconds: (seconds) => {
    const queryTimeoutSeconds = Math.max(0, Math.min(3600, Math.round(seconds)));
    set({ queryTimeoutSeconds });
    schedulePersistPrefs(snapshotPrefs({ ...get(), queryTimeoutSeconds }));
  },

  setAiConfig: (partial) => {
    const aiConfig = { ...get().aiConfig, ...partial };
    set({ aiConfig });
    schedulePersistPrefs(snapshotPrefs({ ...get(), aiConfig }));
  },

  addCustomSnippet: (snippet) => {
    const next: SqlSnippet = { ...snippet, id: `snip-${Date.now()}` };
    const customSnippets = [...get().customSnippets, next];
    set({ customSnippets });
    schedulePersistPrefs(snapshotPrefs({ ...get(), customSnippets }));
  },

  deleteCustomSnippet: (id) => {
    const customSnippets = get().customSnippets.filter((s) => s.id !== id);
    set({ customSnippets });
    schedulePersistPrefs(snapshotPrefs({ ...get(), customSnippets }));
  },

  addProfile: (raw) => {
    const name = raw.trim();
    if (!name || get().profiles.includes(name)) return;
    const profiles = [...get().profiles, name];
    set({ profiles });
    schedulePersistPrefs(snapshotPrefs({ ...get(), profiles }));
  },

  deleteProfile: (name) => {
    const profiles = get().profiles.filter((p) => p !== name);
    const activeProfile = get().activeProfile === name ? null : get().activeProfile;
    const profileByConnectionId = { ...get().profileByConnectionId };
    for (const [cid, p] of Object.entries(profileByConnectionId)) {
      if (p === name) delete profileByConnectionId[cid];
    }
    set({ profiles, activeProfile, profileByConnectionId });
    schedulePersistPrefs(snapshotPrefs({ ...get(), profiles, activeProfile, profileByConnectionId }));
  },

  setActiveProfile: (activeProfile) => {
    set({ activeProfile });
    schedulePersistPrefs(snapshotPrefs({ ...get(), activeProfile }));
  },

  assignConnectionProfile: (connectionId, profile) => {
    const profileByConnectionId = { ...get().profileByConnectionId };
    if (!profile) delete profileByConnectionId[connectionId];
    else profileByConnectionId[connectionId] = profile;
    set({ profileByConnectionId });
    schedulePersistPrefs(snapshotPrefs({ ...get(), profileByConnectionId }));
  },

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setShortcutsOpen: (open) => set({ shortcutsOpen: open }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setSchemaCompareOpen: (open) => set({ schemaCompareOpen: open }),
  setGlobalSearchOpen: (open) => set({ globalSearchOpen: open }),
  setDataCompareOpen: (open) => set({ dataCompareOpen: open }),
  setAuditLogOpen: (open) => set({ auditLogOpen: open }),
  openCreateTableModal: (createTableTarget) => set({ createTableTarget }),
  closeCreateTableModal: () => set({ createTableTarget: null }),
  openSchemaDumpModal: (schemaDumpTarget) => set({ schemaDumpTarget }),
  closeSchemaDumpModal: () => set({ schemaDumpTarget: null }),
  openMockDataModal: (mockDataTarget) => set({ mockDataTarget }),
  closeMockDataModal: () => set({ mockDataTarget: null }),
  openObjectDesignerModal: (objectDesignerTarget) => set({ objectDesignerTarget }),
  closeObjectDesignerModal: () => set({ objectDesignerTarget: null }),
  openBackupRestoreModal: (backupRestoreTarget) => set({ backupRestoreTarget }),
  closeBackupRestoreModal: () => set({ backupRestoreTarget: null }),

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
