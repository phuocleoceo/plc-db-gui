import { create } from "zustand";
import {
  api,
  type ActiveSessionInfo,
  type ConnectionConfig,
  type ConnectionFolder,
} from "../lib/bindings";
import { withHostKeyTrust } from "../lib/sshTrust";
import { errorText } from "../lib/format";
import { useUiStore } from "./useUiStore";
import {
  registerWorkspaceSessionLookup,
  useWorkspaceStore,
} from "./useWorkspaceStore";

interface ConnectionState {
  connections: ConnectionConfig[];
  folders: ConnectionFolder[];
  activeSessions: Record<string, ActiveSessionInfo>;
  selectedSessionId: string | null;
  connectingIds: Record<string, boolean>;
  reconnectingIds: Record<string, boolean>;
  staleSessionIds: Record<string, boolean>;
  error: string | null;

  loadConnections: () => Promise<void>;
  saveConnection: (config: ConnectionConfig) => Promise<ConnectionConfig>;
  deleteConnection: (connectionId: string) => Promise<void>;
  duplicateConnection: (conn: ConnectionConfig) => Promise<ConnectionConfig>;
  saveFolder: (folder: ConnectionFolder) => Promise<ConnectionFolder>;
  deleteFolder: (folderId: string) => Promise<void>;
  connect: (connectionId: string) => Promise<ActiveSessionInfo>;
  disconnect: (sessionId: string) => Promise<void>;
  switchSessionDatabase: (sessionId: string, database: string) => Promise<ActiveSessionInfo>;
  pingSession: (sessionId: string) => Promise<boolean>;
  reconnectSession: (sessionId: string) => Promise<ActiveSessionInfo>;
  markSessionStale: (sessionId: string, stale: boolean) => void;
  selectSession: (sessionId: string | null) => void;
  getSessionByConnection: (connectionId: string) => ActiveSessionInfo | undefined;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  connections: [],
  folders: [],
  activeSessions: {},
  selectedSessionId: null,
  connectingIds: {},
  reconnectingIds: {},
  staleSessionIds: {},
  error: null,

  loadConnections: async () => {
    try {
      const [connections, folders, sessions] = await Promise.all([
        api.listConnections(),
        api.listFolders(),
        api.listActiveSessions(),
      ]);
      const activeSessions: Record<string, ActiveSessionInfo> = {};
      for (const s of sessions) {
        activeSessions[s.sessionId] = s;
      }
      set({
        connections,
        folders,
        activeSessions,
        selectedSessionId: get().selectedSessionId ?? sessions[0]?.sessionId ?? null,
        error: null,
      });
    } catch (err) {
      set({ error: errorText(err) });
    }
  },

  saveConnection: async (config) => {
    const saved = await api.saveConnection(config);
    set((state) => {
      const idx = state.connections.findIndex((c) => c.id === saved.id);
      const next = [...state.connections];
      if (idx >= 0) next[idx] = saved;
      else next.push(saved);

      // U-28: Live-sync environment, color, readOnly, and name into any open session
      const nextSessions = { ...state.activeSessions };
      for (const [sid, sess] of Object.entries(nextSessions)) {
        if (sess.connectionId === saved.id) {
          nextSessions[sid] = {
            ...sess,
            connectionName: saved.name,
            environment: saved.environment,
            color: saved.color,
            readOnly: saved.readOnly,
          };
        }
      }

      return { connections: next, activeSessions: nextSessions };
    });
    return saved;
  },

  deleteConnection: async (connectionId) => {
    await api.deleteConnection(connectionId);
    useWorkspaceStore.getState().closeTabsForConnection(connectionId);
    set((state) => ({
      connections: state.connections.filter((c) => c.id !== connectionId),
    }));
  },

  duplicateConnection: async (conn) => {
    const now = new Date().toISOString();
    return get().saveConnection({
      ...conn,
      id: "",
      name: `${conn.name} (Copy)`,
      password: null,
      hasPassword: false,
      createdAt: now,
      updatedAt: now,
    });
  },

  saveFolder: async (folder) => {
    const saved = await api.saveFolder(folder);
    set((state) => {
      const idx = state.folders.findIndex((f) => f.id === saved.id);
      const next = [...state.folders];
      if (idx >= 0) next[idx] = saved;
      else next.push(saved);
      return { folders: next };
    });
    return saved;
  },

  deleteFolder: async (folderId) => {
    await api.deleteFolder(folderId);
    set((state) => ({
      folders: state.folders.filter((f) => f.id !== folderId),
      connections: state.connections.map((c) =>
        c.folderId === folderId ? { ...c, folderId: null } : c,
      ),
    }));
  },

  connect: async (connectionId) => {
    set((state) => ({
      connectingIds: { ...state.connectingIds, [connectionId]: true },
      error: null,
    }));
    try {
      const session = await withHostKeyTrust(() => api.connectSession(connectionId));
      set((state) => {
        const nextConnecting = { ...state.connectingIds };
        delete nextConnecting[connectionId];
        return {
          connectingIds: nextConnecting,
          activeSessions: { ...state.activeSessions, [session.sessionId]: session },
          selectedSessionId: session.sessionId,
        };
      });
      return session;
    } catch (err) {
      set((state) => {
        const nextConnecting = { ...state.connectingIds };
        delete nextConnecting[connectionId];
        return { connectingIds: nextConnecting, error: errorText(err) };
      });
      throw err;
    }
  },

  disconnect: async (sessionId) => {
    await api.disconnectSession(sessionId);
    useWorkspaceStore.getState().closeTabsForSession(sessionId);
    set((state) => {
      const next = { ...state.activeSessions };
      delete next[sessionId];
      const nextStale = { ...state.staleSessionIds };
      delete nextStale[sessionId];
      const remainingIds = Object.keys(next);
      return {
        activeSessions: next,
        staleSessionIds: nextStale,
        selectedSessionId:
          state.selectedSessionId === sessionId ? remainingIds[0] ?? null : state.selectedSessionId,
      };
    });
  },

  switchSessionDatabase: async (sessionId, database) => {
    const updated = await api.switchSessionDatabase(sessionId, database);
    set((state) => {
      const nextStale = { ...state.staleSessionIds };
      delete nextStale[sessionId];
      return {
        activeSessions: { ...state.activeSessions, [sessionId]: updated },
        staleSessionIds: nextStale,
      };
    });
    return updated;
  },

  pingSession: async (sessionId) => {
    try {
      const ok = await api.pingSession(sessionId);
      set((state) => {
        const nextStale = { ...state.staleSessionIds };
        if (ok) delete nextStale[sessionId];
        else nextStale[sessionId] = true;
        return { staleSessionIds: nextStale };
      });
      return ok;
    } catch {
      set((state) => ({
        staleSessionIds: { ...state.staleSessionIds, [sessionId]: true },
      }));
      return false;
    }
  },

  reconnectSession: async (sessionId) => {
    set((state) => ({
      reconnectingIds: { ...state.reconnectingIds, [sessionId]: true },
    }));
    try {
      const updated = await withHostKeyTrust(() => api.reconnectSession(sessionId));
      set((state) => {
        const nextRec = { ...state.reconnectingIds };
        delete nextRec[sessionId];
        const nextStale = { ...state.staleSessionIds };
        delete nextStale[sessionId];
        return {
          reconnectingIds: nextRec,
          staleSessionIds: nextStale,
          activeSessions: { ...state.activeSessions, [sessionId]: updated },
        };
      });
      return updated;
    } catch (err) {
      set((state) => {
        const nextRec = { ...state.reconnectingIds };
        delete nextRec[sessionId];
        return { reconnectingIds: nextRec };
      });
      throw err;
    }
  },

  markSessionStale: (sessionId, stale) =>
    set((state) => {
      const nextStale = { ...state.staleSessionIds };
      if (stale) nextStale[sessionId] = true;
      else delete nextStale[sessionId];
      return { staleSessionIds: nextStale };
    }),

  selectSession: (sessionId) => set({ selectedSessionId: sessionId }),

  getSessionByConnection: (connectionId) =>
    Object.values(get().activeSessions).find((s) => s.connectionId === connectionId),
}));

registerWorkspaceSessionLookup(
  () => useConnectionStore.getState().activeSessions,
  (title) => {
    useUiStore.getState().pushToast({
      kind: "warning",
      title: `Cannot reopen "${title}"`,
      detail: "Its database connection is currently disconnected.",
    });
  },
);
