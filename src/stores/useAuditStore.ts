import { create } from "zustand";
import { api, type AuditLogRecord, type EnvironmentTag } from "../lib/bindings";

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  connectionName: string;
  environment: EnvironmentTag;
  action: "DDL" | "DML" | "CHANGESET" | "DROP" | "TRUNCATE" | "KILL" | "QUERY";
  summary: string;
  sqlPreview: string;
  status: "success" | "error";
  detail?: string;
}

const LEGACY_AUDIT_KEY = "plc-db-gui:audit-log";
const MAX_AUDIT_ENTRIES = 1000;

function toEntry(r: AuditLogRecord): AuditLogEntry {
  const validEnv: EnvironmentTag =
    r.environment === "prod" || r.environment === "staging" ? r.environment : "dev";
  const validAction = (
    ["DDL", "DML", "CHANGESET", "DROP", "TRUNCATE", "KILL", "QUERY"] as const
  ).includes(r.action as AuditLogEntry["action"])
    ? (r.action as AuditLogEntry["action"])
    : "QUERY";
  const validStatus: "success" | "error" = r.status === "error" ? "error" : "success";
  return {
    id: r.id,
    timestamp: r.timestamp,
    connectionName: r.connectionName,
    environment: validEnv,
    action: validAction,
    summary: r.summary,
    sqlPreview: r.sqlPreview,
    status: validStatus,
    detail: r.detail ?? undefined,
  };
}

interface AuditState {
  entries: AuditLogEntry[];
  hydrated: boolean;
  loadFromStore: () => Promise<void>;
  record: (entry: Omit<AuditLogEntry, "id" | "timestamp">) => void;
  clear: () => void;
}

let auditCounter = 1;

export const useAuditStore = create<AuditState>((set, get) => ({
  entries: [],
  hydrated: false,

  loadFromStore: async () => {
    try {
      // One-time migration from legacy localStorage into SQLite LocalStore
      if (typeof window !== "undefined") {
        const legacyRaw = window.localStorage.getItem(LEGACY_AUDIT_KEY);
        if (legacyRaw) {
          try {
            const legacy = JSON.parse(legacyRaw) as AuditLogEntry[];
            if (Array.isArray(legacy)) {
              for (const item of legacy.slice(0, 200)) {
                await api
                  .recordAuditLog({
                    id: item.id || `migrated-${Date.now()}-${auditCounter++}`,
                    timestamp: item.timestamp || new Date().toISOString(),
                    connectionName: item.connectionName || "Connection",
                    environment: item.environment || "dev",
                    action: item.action || "QUERY",
                    summary: item.summary || "",
                    sqlPreview: item.sqlPreview || "",
                    status: item.status || "success",
                    detail: item.detail ?? null,
                  })
                  .catch(() => undefined);
              }
            }
          } catch {
            // ignore malformed legacy data
          }
          window.localStorage.removeItem(LEGACY_AUDIT_KEY);
        }
      }

      const rows = await api.listAuditLogs(MAX_AUDIT_ENTRIES);
      set({ entries: rows.map(toEntry), hydrated: true });
    } catch {
      set({ hydrated: true });
    }
  },

  record: (entry) => {
    const full: AuditLogEntry = {
      ...entry,
      id: `audit-${Date.now()}-${auditCounter++}`,
      timestamp: new Date().toISOString(),
    };
    set((state) => ({
      entries: [full, ...state.entries].slice(0, MAX_AUDIT_ENTRIES),
    }));
    void api
      .recordAuditLog({
        id: full.id,
        timestamp: full.timestamp,
        connectionName: full.connectionName,
        environment: full.environment,
        action: full.action,
        summary: full.summary,
        sqlPreview: full.sqlPreview,
        status: full.status,
        detail: full.detail ?? null,
      })
      .catch(() => undefined);
  },

  clear: () => {
    if (get().entries.length === 0) return;
    set({ entries: [] });
    void api.clearAuditLogs().catch(() => undefined);
  },
}));
