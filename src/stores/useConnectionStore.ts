import { create } from "zustand";
import {
  api,
  type ActiveSessionInfo,
  type ConnectionConfig,
  type ConnectionFolder,
} from "../lib/bindings";
import { withHostKeyTrust } from "../lib/sshTrust";
import { errorText } from "../lib/format";

interface ConnectionState {
  connections: ConnectionConfig[];
  folders: ConnectionFolder[];
  activeSessions: Record<string, ActiveSessionInfo>;
  selectedSessionId: string | null;
  connectingIds: Record<string, boolean>;
  error: string | null;

  loadConnections: () => Promise<void>;
  saveConnection: (config: ConnectionConfig) => Promise<ConnectionConfig>;
  deleteConnection: (connectionId: string) => Promise<void>;
  connect: (connectionId: string) => Promise<ActiveSessionInfo>;
  disconnect: (sessionId: string) => Promise<void>;
  selectSession: (sessionId: string | null) => void;
  getSessionByConnection: (connectionId: string) => ActiveSessionInfo | undefined;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  connections: [],
  folders: [],
  activeSessions: {},
  selectedSessionId: null,
  connectingIds: {},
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
    set((state) => ({
      connections: state.connections.filter((c) => c.id !== connectionId),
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
    set((state) => {
      const next = { ...state.activeSessions };
      delete next[sessionId];
      const remainingIds = Object.keys(next);
      return {
        activeSessions: next,
        selectedSessionId:
          state.selectedSessionId === sessionId ? remainingIds[0] ?? null : state.selectedSessionId,
      };
    });
  },

  selectSession: (sessionId) => set({ selectedSessionId: sessionId }),

  getSessionByConnection: (connectionId) =>
    Object.values(get().activeSessions).find((s) => s.connectionId === connectionId),
}));
