import { create } from "zustand";
import { api, type TransactionState } from "../lib/bindings";
import { useConnectionStore } from "./useConnectionStore";
import { useUiStore } from "./useUiStore";
import { errorText } from "../lib/format";

/**
 * Pending-transaction state across SQL engines (Postgres, MySQL, MSSQL, SQLite, Oracle).
 * Non-SQL engines (Redis, MongoDB) are skipped.
 */
interface TransactionStoreState {
  bySession: Record<string, TransactionState>;
  /** Re-reads the state after anything that may have changed it. */
  refresh: (sessionId: string) => Promise<TransactionState | null>;
  begin: (sessionId: string) => Promise<boolean>;
  commit: (sessionId: string) => Promise<boolean>;
  rollback: (sessionId: string) => Promise<boolean>;
  setAutoCommit: (sessionId: string, autoCommit: boolean) => Promise<boolean>;
  clear: (sessionId: string) => void;
}

export function isSqlTransactionSession(sessionId: string): boolean {
  const engine = useConnectionStore.getState().activeSessions[sessionId]?.engine;
  return Boolean(engine && engine !== "redis" && engine !== "mongoDb");
}

export function isManualTransactionSession(sessionId: string): boolean {
  return isSqlTransactionSession(sessionId);
}

export const useTransactionStore = create<TransactionStoreState>((set) => ({
  bySession: {},

  refresh: async (sessionId) => {
    if (!isSqlTransactionSession(sessionId)) return null;
    try {
      const state = await api.getTransactionState(sessionId);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      return state;
    } catch {
      return null;
    }
  },

  begin: async (sessionId) => {
    try {
      const state = await api.beginTransaction(sessionId);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      useUiStore.getState().setStatusMessage("Transaction started");
      return true;
    } catch (err) {
      useUiStore.getState().pushToast({
        kind: "error",
        title: "Failed to begin transaction",
        detail: errorText(err),
      });
      return false;
    }
  },

  commit: async (sessionId) => {
    try {
      const state = await api.commitTransaction(sessionId);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      useUiStore.getState().setStatusMessage("Commit complete");
      return true;
    } catch (err) {
      useUiStore.getState().pushToast({ kind: "error", title: "Commit failed", detail: errorText(err) });
      return false;
    }
  },

  rollback: async (sessionId) => {
    try {
      const state = await api.rollbackTransaction(sessionId);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      useUiStore.getState().setStatusMessage("Rollback complete");
      return true;
    } catch (err) {
      useUiStore.getState().pushToast({ kind: "error", title: "Rollback failed", detail: errorText(err) });
      return false;
    }
  },

  setAutoCommit: async (sessionId, autoCommit) => {
    try {
      const state = await api.setAutoCommit(sessionId, autoCommit);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      useUiStore
        .getState()
        .setStatusMessage(autoCommit ? "Auto-Commit enabled" : "Manual transaction mode enabled");
      return true;
    } catch (err) {
      useUiStore.getState().pushToast({
        kind: "error",
        title: "Failed to switch transaction mode",
        detail: errorText(err),
      });
      return false;
    }
  },

  clear: (sessionId) =>
    set((s) => {
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));
