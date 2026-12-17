import { create } from "zustand";
import {
  api,
  type CachedTableMeta,
  type DatabaseInfo,
  type SchemaCache,
  type SchemaInfo,
  type TableSummary,
} from "../lib/bindings";
import { useUiStore } from "./useUiStore";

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

const DEFAULT_SCHEMA_NAMES = ["public", "dbo", "main"];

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
    const inflightKey = `${sessionId}:${forceRefresh ? "refresh" : "init"}`;
    const existingPromise = inflightMetadata.get(inflightKey);
    if (existingPromise) return existingPromise;

    const gen = nextGeneration(sessionId);

    const task = (async () => {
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
        const [databases, schemas, rawCache] = await Promise.all([
          api.listDatabases(sessionId).catch(() => [] as DatabaseInfo[]),
          api.listSchemas(sessionId, null).catch(() => [] as SchemaInfo[]),
          api.getSchemaCache(sessionId, null, forceRefresh).catch((err) => {
            useUiStore.getState().pushToast({
              kind: "warning",
              title: "Schema metadata loaded partially",
              detail: String(err),
            });
            return null;
          }),
        ]);

        // Discard stale response if a newer refresh superseded this one
        if (generationBySession.get(sessionId) !== gen) return;

        if (rawCache?.partial) {
          useUiStore.getState().pushToast({
            kind: "warning",
            title: "Schema cache is partial",
            detail: rawCache.error ?? "Some database objects could not be inspected.",
          });
        }

        const prevMeta = get().bySession[sessionId];
        const tablesBySchema: Record<string, TableSummary[]> = {
          ...(prevMeta?.tablesBySchema ?? {}),
        };

        if (schemas.length > 0) {
          // Preload the engine's default schema (schemas are sorted alphabetically,
          // so schemas[0] is often e.g. "audit" rather than "public").
          const preferred = schemas.find((s) => DEFAULT_SCHEMA_NAMES.includes(s.name));
          const firstSchema = (preferred ?? schemas[0]).name;
          tablesBySchema[firstSchema] = await api
            .listTables(sessionId, null, firstSchema)
            .catch(() => tablesBySchema[firstSchema] ?? []);
        } else {
          tablesBySchema["default"] = await api
            .listTables(sessionId, null, null)
            .catch(() => tablesBySchema["default"] ?? []);
        }

        if (generationBySession.get(sessionId) !== gen) return;

        const mergedCache = mergeSchemaCacheWithSharing(prevMeta?.cache ?? null, rawCache);

        set((state) => ({
          bySession: {
            ...state.bySession,
            [sessionId]: {
              databases,
              schemas,
              tablesBySchema,
              cache: mergedCache,
              loading: false,
            },
          },
        }));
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

    const promise = (async () => {
      try {
        const tables = await api.listTables(sessionId, database, schema);
        const cur = get().bySession[sessionId];
        set((state) => ({
          bySession: {
            ...state.bySession,
            [sessionId]: {
              databases: cur?.databases ?? [],
              schemas: cur?.schemas ?? [],
              cache: cur?.cache ?? null,
              loading: false,
              tablesBySchema: {
                ...(cur?.tablesBySchema ?? {}),
                [key]: tables,
              },
            },
          },
        }));
        return tables;
      } finally {
        inflightTables.delete(inflightKey);
      }
    })();

    inflightTables.set(inflightKey, promise);
    return promise;
  },

  clearSession: (sessionId) => {
    generationBySession.delete(sessionId);
    set((state) => {
      const next = { ...state.bySession };
      delete next[sessionId];
      return { bySession: next };
    });
  },
}));
