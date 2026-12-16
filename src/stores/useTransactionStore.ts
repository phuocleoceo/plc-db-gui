import { create } from "zustand";
import { api, type TransactionState } from "../lib/bindings";
import { useConnectionStore } from "./useConnectionStore";
import { useUiStore } from "./useUiStore";

/**
 * Pending-transaction state for manual-commit sessions (Oracle). Other engines
 * auto-commit, so they are never queried (no extra IPC per statement).
 */
interface TransactionStoreState {
  bySession: Record<string, TransactionState>;
  /** Re-reads the state after anything that may have changed it. */
  refresh: (sessionId: string) => Promise<TransactionState | null>;
  commit: (sessionId: string) => Promise<boolean>;
  rollback: (sessionId: string) => Promise<boolean>;
  clear: (sessionId: string) => void;
}

export function isManualTransactionSession(sessionId: string): boolean {
  return useConnectionStore.getState().activeSessions[sessionId]?.engine === "oracle";
}

const errorText = (err: unknown) =>
  typeof err === "object" && err && "message" in err ? String(err.message) : String(err);

export const useTransactionStore = create<TransactionStoreState>((set) => ({
  bySession: {},

  refresh: async (sessionId) => {
    if (!isManualTransactionSession(sessionId)) return null;
    try {
      const state = await api.getTransactionState(sessionId);
      set((s) => ({ bySession: { ...s.bySession, [sessionId]: state } }));
      return state;
    } catch {
      return null;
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

  clear: (sessionId) =>
    set((s) => {
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));
