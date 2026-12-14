import { create } from "zustand";
import {
  api,
  type DatabaseInfo,
  type SchemaCache,
  type SchemaInfo,
  type TableSummary,
} from "../lib/bindings";

export interface SessionMetadata {
  databases: DatabaseInfo[];
  schemas: SchemaInfo[];
  tablesBySchema: Record<string, TableSummary[]>;
  cache: SchemaCache | null;
  loading: boolean;
}

interface SchemaStoreState {
  bySession: Record<string, SessionMetadata>;

  loadSessionMetadata: (sessionId: string, forceRefresh?: boolean) => Promise<void>;
  loadTablesForSchema: (
    sessionId: string,
    database: string | null,
    schema: string | null,
  ) => Promise<TableSummary[]>;
  clearSession: (sessionId: string) => void;
}

export const useSchemaStore = create<SchemaStoreState>((set, get) => ({
  bySession: {},

  loadSessionMetadata: async (sessionId, forceRefresh = false) => {
    set((state) => ({
      bySession: {
        ...state.bySession,
        [sessionId]: {
          databases: state.bySession[sessionId]?.databases ?? [],
          schemas: state.bySession[sessionId]?.schemas ?? [],
          tablesBySchema: state.bySession[sessionId]?.tablesBySchema ?? {},
          cache: state.bySession[sessionId]?.cache ?? null,
          loading: true,
        },
      },
    }));

    try {
      const [databases, schemas, cache] = await Promise.all([
        api.listDatabases(sessionId).catch(() => [] as DatabaseInfo[]),
        api.listSchemas(sessionId, null).catch(() => [] as SchemaInfo[]),
        api.getSchemaCache(sessionId, null, forceRefresh).catch(() => null),
      ]);

      const tablesBySchema: Record<string, TableSummary[]> = {};
      if (schemas.length > 0) {
        const firstSchema = schemas[0].name;
        tablesBySchema[firstSchema] = await api
          .listTables(sessionId, null, firstSchema)
          .catch(() => []);
      } else {
        tablesBySchema["default"] = await api.listTables(sessionId, null, null).catch(() => []);
      }

      set((state) => ({
        bySession: {
          ...state.bySession,
          [sessionId]: {
            databases,
            schemas,
            tablesBySchema,
            cache,
            loading: false,
          },
        },
      }));
    } catch {
      set((state) => ({
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...(state.bySession[sessionId] ?? {
              databases: [],
              schemas: [],
              tablesBySchema: {},
              cache: null,
            }),
            loading: false,
          },
        },
      }));
    }
  },

  loadTablesForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const tables = await api.listTables(sessionId, database, schema);
    const existing = get().bySession[sessionId];
    set((state) => ({
      bySession: {
        ...state.bySession,
        [sessionId]: {
          databases: existing?.databases ?? [],
          schemas: existing?.schemas ?? [],
          cache: existing?.cache ?? null,
          loading: false,
          tablesBySchema: {
            ...(existing?.tablesBySchema ?? {}),
            [key]: tables,
          },
        },
      },
    }));
    return tables;
  },

  clearSession: (sessionId) =>
    set((state) => {
      const next = { ...state.bySession };
      delete next[sessionId];
      return { bySession: next };
    }),
}));
