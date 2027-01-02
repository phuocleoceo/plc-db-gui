import { create } from "zustand";
import {
  api,
  type CachedTableMeta,
  type DatabaseInfo,
  type RoutineDef,
  type SchemaCache,
  type SchemaInfo,
  type SequenceDef,
  type TableStructure,
  type TableSummary,
  type TriggerDef,
  type TypeDef,
} from "../lib/bindings";
import { errorText } from "../lib/format";
import { useConnectionStore } from "./useConnectionStore";
import { useUiStore } from "./useUiStore";

export interface SessionMetadata {
  databases: DatabaseInfo[];
  schemas: SchemaInfo[];
  tablesBySchema: Record<string, TableSummary[]>;
  triggersBySchema?: Record<string, TriggerDef[]>;
  routinesBySchema?: Record<string, RoutineDef[]>;
  sequencesBySchema?: Record<string, SequenceDef[]>;
  typesBySchema?: Record<string, TypeDef[]>;
  structuresByTable?: Record<string, TableStructure>;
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
  loadTriggersForSchema: (
    sessionId: string,
    database: string | null,
    schema: string | null,
  ) => Promise<TriggerDef[]>;
  loadRoutinesForSchema: (
    sessionId: string,
    database: string | null,
    schema: string | null,
  ) => Promise<RoutineDef[]>;
  loadSequencesForSchema: (
    sessionId: string,
    database: string | null,
    schema: string | null,
  ) => Promise<SequenceDef[]>;
  loadTypesForSchema: (
    sessionId: string,
    database: string | null,
    schema: string | null,
  ) => Promise<TypeDef[]>;
  loadTableStructureCached: (
    sessionId: string,
    schema: string | null,
    table: string,
    forceRefresh?: boolean,
  ) => Promise<TableStructure>;
  /** Shifts a table's row estimate after a local insert / delete, without re-counting. */
  adjustRowEstimate: (sessionId: string, schema: string, table: string, delta: number) => void;
  clearSession: (sessionId: string) => void;
}

const DEFAULT_SCHEMA_NAMES = ["public", "dbo", "main"];

/** Schemas the user chose to see (`ConnectionConfig.visibleSchemas`); no choice: all of them. */
export function filterVisibleSchemas(
  schemas: SchemaInfo[],
  visible: string[] | null | undefined,
): SchemaInfo[] {
  if (!visible || visible.length === 0) return schemas;
  const wanted = new Set(visible);
  return schemas.filter((s) => wanted.has(s.name));
}

function isMongoSession(sessionId: string): boolean {
  return useConnectionStore.getState().activeSessions[sessionId]?.engine === "mongoDb";
}

function visibleSchemasOfSession(sessionId: string): string[] | null {
  const { activeSessions, connections } = useConnectionStore.getState();
  const connectionId = activeSessions[sessionId]?.connectionId;
  return connections.find((c) => c.id === connectionId)?.visibleSchemas ?? null;
}

// Single-flight deduplication + generation counters inspired by DbGate's cache.ts (U-10)
const inflightMetadata = new Map<string, Promise<void>>();
const inflightTables = new Map<string, Promise<TableSummary[]>>();
const generationBySession = new Map<string, number>();

function nextGeneration(sessionId: string): number {
  const next = (generationBySession.get(sessionId) ?? 0) + 1;
  generationBySession.set(sessionId, next);
  return next;
}

/**
 * Structural sharing on `SchemaCache.tables`: preserves object identity for unchanged
 * tables so memoized UI components & autocomplete don't needlessly re-render (U-10).
 */
function mergeSchemaCacheWithSharing(
  prev: SchemaCache | null,
  next: SchemaCache | null,
): SchemaCache | null {
  if (!next) return prev;
  if (!prev) return next;
  if (prev.version != null && next.version != null && prev.version === next.version) {
    return prev;
  }

  const prevByKey = new Map<string, CachedTableMeta>();
  for (const t of prev.tables) {
    prevByKey.set(`${t.schema ?? ""}.${t.name}`, t);
  }

  const prevHashes = prev.tableHashes ?? {};
  const nextHashes = next.tableHashes ?? {};
  const sharedTables = next.tables.map((t) => {
    const key = `${t.schema ?? ""}.${t.name}`;
    const prevTable = prevByKey.get(key);
    if (
      prevTable &&
      prevHashes[key] &&
      nextHashes[key] &&
      prevHashes[key] === nextHashes[key]
    ) {
      return prevTable;
    }
    return t;
  });

  // Nothing changed: keep the previous object so subscribers (autocomplete index,
  // object tree) don't recompute or re-render.
  const unchanged =
    sharedTables.length === prev.tables.length &&
    sharedTables.every((t, idx) => t === prev.tables[idx]) &&
    (prev.database ?? null) === (next.database ?? null) &&
    Boolean(prev.partial) === Boolean(next.partial) &&
    (prev.error ?? null) === (next.error ?? null) &&
    prev.schemas.length === next.schemas.length &&
    prev.schemas.every((s, idx) => s === next.schemas[idx]);
  if (unchanged) return prev;

  return { ...next, tables: sharedTables };
}

export const useSchemaStore = create<SchemaStoreState>((set, get) => ({
  bySession: {},

  loadSessionMetadata: async (sessionId, forceRefresh = false) => {
    const visible = visibleSchemasOfSession(sessionId);
    // The selection is part of the key: a load started for the previous one is no match.
    const inflightKey = JSON.stringify([sessionId, forceRefresh, visible]);
    const existingPromise = inflightMetadata.get(inflightKey);
    if (existingPromise) return existingPromise;

    const gen = nextGeneration(sessionId);
    const isMongo = isMongoSession(sessionId);

    const task = (async () => {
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
            loading: true,
          },
        },
      }));

      try {
        const [databases, schemas] = await Promise.all([
          api.listDatabases(sessionId).catch(() => [] as DatabaseInfo[]),
          api.listSchemas(sessionId, null).catch((err) => {
            // Other engines fall back to a "default" node; MongoDB would show nothing.
            if (isMongo) {
              useUiStore.getState().pushToast({
                kind: "error",
                title: "Failed to list databases",
                detail: errorText(err),
              });
            }
            return [] as SchemaInfo[];
          }),
        ]);

        // Discard stale response if a newer refresh superseded this one
        if (generationBySession.get(sessionId) !== gen) return;

        const before = get().bySession[sessionId]?.tablesBySchema ?? {};
        const toLoad = new Set<string | null>();
        if (schemas.length > 0) {
          // Preload the engine's default schema (schemas are sorted alphabetically,
          // so schemas[0] is often e.g. "audit" rather than "public").
          const shown = filterVisibleSchemas(schemas, visible);
          // MongoDB counts every collection of a database it lists: only preload the one
          // named in the connection, the others load when opened.
          const mongoDefault = databases.find((d) => d.isDefault && d.name !== "admin")?.name;
          const first = isMongo
            ? shown.find((s) => s.name === mongoDefault)
            : (shown.find((s) => DEFAULT_SCHEMA_NAMES.includes(s.name)) ?? shown[0]);
          if (first && (forceRefresh || !before[first.name])) toLoad.add(first.name);
          // A refresh also reloads the other schemas opened so far.
          if (forceRefresh) {
            for (const s of schemas) if (before[s.name]) toLoad.add(s.name);
          }
        } else if (!isMongo) {
          toLoad.add(null);
        }
        const loaded: Record<string, TableSummary[]> = {};
        await Promise.all(
          [...toLoad].map(async (name) => {
            const key = name ?? "default";
            try {
              loaded[key] = await api.listTables(sessionId, null, name);
            } catch {
              // Left unloaded, not empty: opening the node retries and reports the error.
              if (before[key]) loaded[key] = before[key];
            }
          }),
        );

        if (generationBySession.get(sessionId) !== gen) return;

        // Show the tree now: the autocomplete cache below reads every column, which
        // takes far longer on large schemas (and Oracle serves one call at a time).
        set((state) => {
          const prev = state.bySession[sessionId];
          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...prev,
                databases,
                schemas,
                tablesBySchema: { ...prev?.tablesBySchema, ...loaded },
                cache: prev?.cache ?? null,
                loading: true,
              },
            },
          };
        });

        const rawCache = await api
          .getSchemaCache(sessionId, null, forceRefresh)
          .catch((err) => {
            useUiStore.getState().pushToast({
              kind: "warning",
              title: "Schema metadata loaded partially",
              detail: errorText(err),
            });
            return null;
          });

        if (generationBySession.get(sessionId) !== gen) return;

        if (rawCache?.partial) {
          useUiStore.getState().pushToast({
            kind: "warning",
            title: "Schema cache is partial",
            detail: rawCache.error ?? "Some database objects could not be inspected.",
          });
        }

        set((state) => {
          const current = state.bySession[sessionId];
          if (!current) return state;
          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...current,
                cache: mergeSchemaCacheWithSharing(current.cache, rawCache),
                loading: false,
              },
            },
          };
        });
      } catch {
        if (generationBySession.get(sessionId) !== gen) return;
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
      } finally {
        inflightMetadata.delete(inflightKey);
      }
    })();

    inflightMetadata.set(inflightKey, task);
    return task;
  },

  loadTablesForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const inflightKey = `${sessionId}:${key}`;
    const existing = inflightTables.get(inflightKey);
    if (existing) return existing;

    const gen = generationBySession.get(sessionId);
    const promise = (async () => {
      try {
        const tables = await api.listTables(sessionId, database, schema);
        if (gen !== undefined && generationBySession.get(sessionId) !== gen) {
          return tables;
        }
        set((state) => {
          const cur = state.bySession[sessionId];
          if (!cur) return state;
          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...cur,
                loading: false,
                tablesBySchema: {
                  ...cur.tablesBySchema,
                  [key]: tables,
                },
              },
            },
          };
        });
        return tables;
      } finally {
        inflightTables.delete(inflightKey);
      }
    })();

    inflightTables.set(inflightKey, promise);
    return promise;
  },

  loadTriggersForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const triggers = await api.listTriggers(sessionId, database, schema);
    set((state) => {
      const cur = state.bySession[sessionId];
      if (!cur) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...cur,
            triggersBySchema: { ...(cur.triggersBySchema ?? {}), [key]: triggers },
          },
        },
      };
    });
    return triggers;
  },

  loadRoutinesForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const routines = await api.listRoutines(sessionId, database, schema);
    set((state) => {
      const cur = state.bySession[sessionId];
      if (!cur) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...cur,
            routinesBySchema: { ...(cur.routinesBySchema ?? {}), [key]: routines },
          },
        },
      };
    });
    return routines;
  },

  loadSequencesForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const sequences = await api.listSequences(sessionId, database, schema);
    set((state) => {
      const cur = state.bySession[sessionId];
      if (!cur) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...cur,
            sequencesBySchema: { ...(cur.sequencesBySchema ?? {}), [key]: sequences },
          },
        },
      };
    });
    return sequences;
  },

  loadTypesForSchema: async (sessionId, database, schema) => {
    const key = schema ?? database ?? "default";
    const types = await api.listTypes(sessionId, database, schema);
    set((state) => {
      const cur = state.bySession[sessionId];
      if (!cur) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...cur,
            typesBySchema: { ...(cur.typesBySchema ?? {}), [key]: types },
          },
        },
      };
    });
    return types;
  },

  loadTableStructureCached: async (sessionId, schema, table, forceRefresh = false) => {
    const key = `${schema ?? ""}.${table}`;
    const existing = get().bySession[sessionId]?.structuresByTable?.[key];
    if (existing && !forceRefresh) return existing;
    const structure = await api.getTableStructure(sessionId, schema, table);
    set((state) => {
      const cur = state.bySession[sessionId];
      if (!cur) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...cur,
            structuresByTable: { ...(cur.structuresByTable ?? {}), [key]: structure },
          },
        },
      };
    });
    return structure;
  },

  adjustRowEstimate: (sessionId, schema, table, delta) =>
    set((state) => {
      const meta = state.bySession[sessionId];
      const tables = meta?.tablesBySchema[schema];
      if (!tables?.some((t) => t.name === table && t.rowCountEstimate != null)) return state;
      const next = tables.map((t) =>
        t.name === table && t.rowCountEstimate != null
          ? { ...t, rowCountEstimate: Math.max(0, t.rowCountEstimate + delta) }
          : t,
      );
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: { ...meta, tablesBySchema: { ...meta.tablesBySchema, [schema]: next } },
        },
      };
    }),

  clearSession: (sessionId) => {
    generationBySession.delete(sessionId);
    set((state) => {
      const next = { ...state.bySession };
      delete next[sessionId];
      return { bySession: next };
    });
  },
}));
