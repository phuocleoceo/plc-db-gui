import { Channel, invoke } from "@tauri-apps/api/core";

// ============================================================================
// Strongly-typed IPC models mirroring Rust `plc-db-core` / `plc-db-io` /
// `plc-db-storage` structs (compatible with `tauri-specta` auto-generation).
// ============================================================================

export type DatabaseEngine =
  | "postgres"
  | "mySql"
  | "sqlite"
  | "mssql"
  | "oracle"
  | "redis"
  | "mongoDb"
  | "duckDb"
  | "clickHouse";

export type EnvironmentTag = "dev" | "staging" | "prod";
export type SslMode = "disable" | "prefer" | "require" | "verifyCa" | "verifyFull";
export type SshAuthMethod = "password" | "privateKey" | "agent";
export type TableKind = "table" | "view" | "materializedView" | "systemTable" | "collection";
export type SortDirection = "asc" | "desc";
export type QueryExecutionMode = "all" | "atCursor" | "selection";
export type CountMode = "none" | "estimated" | "exact";
export type CopyFormat = "csv" | "tsv" | "json" | "markdown" | "sqlInsert" | "sqlUpdate";
export type TruncatedKind = "text" | "json" | "bytes";
export type ExportFormat = "csv" | "json" | "ndjson" | "sqlInsert" | "xlsx";
export type ImportFormat = "csv" | "json" | "ndjson" | "xlsx";
export type IoJobStatus = "running" | "completed" | "cancelled" | "failed";
export type RedisKeyType = "string" | "hash" | "list" | "set" | "zSet" | "stream" | "unknown";

export interface ErrorPayload {
  code: string;
  message: string;
  line?: number | null;
  col?: number | null;
  detail?: string | null;
  /** Present only for `AFFECTED_ROWS_MISMATCH` (UPGRADE-2). */
  affectedRows?: AffectedRowsMismatchInfo | null;
}

/** A checked UPDATE / DELETE matched an unexpected number of rows; the batch was rolled back. */
export interface AffectedRowsMismatchInfo {
  /** Zero-based statement index in the batch. */
  statementIndex: number;
  /** UI row key sent with the edit (`RowUpdate.rowKey` / `RowDelete.rowKey`). */
  rowKey?: string | null;
  expected: number;
  actual: number;
  sqlPreview: string;
}

/**
 * How existing grid rows are identified for UPDATE / DELETE (row identity ladder):
 * primary key → unique NOT NULL key → system row id (+ original values) → all comparable columns.
 */
export type RowIdentityMode =
  | "primaryKey"
  | "uniqueKey"
  | "hiddenRowId"
  | "allColumns"
  | "virtualKey"
  | "readOnly";

/** Physical row locator a table exposes (`TableStructure.hiddenRowId`). */
export type HiddenRowIdKind =
  | { kind: "sqliteRowid"; alias: string }
  | { kind: "pgCtid" }
  | { kind: "oracleRowid" }
  | { kind: "duckDbRowid" };

export type DbValue =
  | { type: "null" }
  | { type: "bool"; value: boolean }
  | { type: "int64"; value: string }
  | { type: "float64"; value: number }
  | { type: "decimal"; value: string }
  | { type: "text"; value: string }
  | { type: "bytes"; value: { base64: string; byte_len: number } }
  | { type: "date"; value: string }
  | { type: "time"; value: string }
  | { type: "timestamp"; value: string }
  | { type: "json"; value: string }
  | { type: "uuid"; value: string }
  | { type: "array"; value: DbValue[] }
  | {
      type: "truncated";
      value: { kind: TruncatedKind; preview: string; total_bytes: number };
    };

export interface CellInspectorPayload {
  columnName: string;
  value: DbValue;
  byteLen: number;
  hexDump?: string | null;
  prettyJson?: string | null;
}

export interface SslConfig {
  mode: SslMode;
  caCertPath?: string | null;
  clientCertPath?: string | null;
  clientKeyPath?: string | null;
  acceptInvalidCerts: boolean;
}

export interface SshTunnelConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  privateKeyPath?: string | null;
  password?: string | null;
  passphrase?: string | null;
  proxyJump?: string | null;
}

/** Detail of `SSH_HOST_KEY_UNKNOWN`: the key a jump host presented for the first time. */
export interface SshHostKeyInfo {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  publicKey: string;
}

export interface SshConfigHost {
  alias: string;
  hostName: string;
  port: number;
  user?: string | null;
  identityFile?: string | null;
}

export interface ConnectionFolder {
  id: string;
  name: string;
  parentId?: string | null;
  sortOrder: number;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  folderId?: string | null;
  engine: DatabaseEngine;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;
  hasPassword: boolean;
  database?: string | null;
  filePath?: string | null;
  connectionUri?: string | null;
  ssl: SslConfig;
  sshTunnel?: SshTunnelConfig | null;
  environment: EnvironmentTag;
  color?: string | null;
  readOnly: boolean;
  redisDb?: number | null;
  /** Oracle: `database` is a SID instead of a service name. */
  oracleUseSid?: boolean;
  /** Oracle: commit after every statement instead of manual COMMIT / ROLLBACK. */
  autoCommit?: boolean;
  /** Connection timeout override in seconds (optional). */
  connectTimeoutSecs?: number | null;
  /** Query timeout override in seconds (optional). */
  queryTimeoutSecs?: number | null;
  /** TCP keepalive interval in seconds (optional). */
  keepaliveSecs?: number | null;
  /** Schemas shown in the tree and offered by autocomplete; null / empty: every schema. */
  visibleSchemas?: string[] | null;
  createdAt: string;
  updatedAt: string;
}

/** Transaction status of a manual-commit session (Oracle). */
export interface TransactionState {
  manual: boolean;
  pending: boolean;
  pendingStatements: number;
}

export interface ParsedConnectionUri {
  engine: DatabaseEngine;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;
  database?: string | null;
  filePath?: string | null;
  sslMode: SslMode;
  redisDb?: number | null;
}

export interface ConnectionTestResult {
  success: boolean;
  serverVersion?: string | null;
  latencyMs: number;
  message: string;
}

export interface ActiveSessionInfo {
  sessionId: string;
  connectionId: string;
  connectionName: string;
  engine: DatabaseEngine;
  environment: EnvironmentTag;
  color?: string | null;
  database?: string | null;
  readOnly: boolean;
  serverVersion?: string | null;
  sshTunnelActive: boolean;
}

export interface DatabaseInfo {
  name: string;
  sizeBytes?: number | null;
  isDefault: boolean;
}

export interface SchemaInfo {
  name: string;
  database?: string | null;
}

export interface TableSummary {
  schema?: string | null;
  name: string;
  kind: TableKind;
  rowCountEstimate?: number | null;
  comment?: string | null;
  /** True when this table is a partitioned parent table. */
  isPartitioned?: boolean;
  /** Parent table reference (e.g. "schema.table" or "table") if this table is a child partition. */
  partitionParent?: string | null;
}

export interface PartitionInfo {
  schema?: string | null;
  name: string;
  strategy?: string | null;
  expression?: string | null;
  rowCountEstimate?: number | null;
  /** True when this partition is itself a table that can be opened directly. */
  isTable: boolean;
}

export interface PartitionParentInfo {
  schema?: string | null;
  name: string;
  strategy?: string | null;
  expression?: string | null;
}

export interface TableRef {
  schema?: string | null;
  name: string;
}

export interface ColumnDef {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue?: string | null;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  comment?: string | null;
  ordinalPosition: number;
}

export interface PrimaryKeyDef {
  name?: string | null;
  columns: string[];
}

export interface ForeignKeyDef {
  name: string;
  columns: string[];
  refSchema?: string | null;
  refTable: string;
  refColumns: string[];
  onUpdate?: string | null;
  onDelete?: string | null;
}

export interface IndexDef {
  name: string;
  columns: string[];
  isUnique: boolean;
  isPrimary: boolean;
  indexType?: string | null;
  /** Partial / expression / prefix / disabled index: never used as a row key. */
  isPartial?: boolean;
}

export interface UniqueConstraintDef {
  name: string;
  columns: string[];
}

export interface TriggerDef {
  name: string;
  tableName: string;
  timing: string;
  event: string;
  definition?: string | null;
}

export interface RoutineDef {
  schema?: string | null;
  name: string;
  kind: string;
  returnType?: string | null;
}

export interface SequenceDef {
  schema?: string | null;
  name: string;
  dataType?: string | null;
  startValue?: string | null;
  incrementBy?: string | null;
  lastValue?: string | null;
  isCycle?: boolean | null;
}

export interface TypeDef {
  schema?: string | null;
  name: string;
  kind: string;
  definition?: string | null;
}

export interface TableStructure {
  schema?: string | null;
  name: string;
  kind: TableKind;
  columns: ColumnDef[];
  primaryKey?: PrimaryKeyDef | null;
  foreignKeys: ForeignKeyDef[];
  indexes: IndexDef[];
  uniqueConstraints: UniqueConstraintDef[];
  triggers: TriggerDef[];
  comment?: string | null;
  hiddenRowId?: HiddenRowIdKind | null;
  partitionStrategy?: string | null;
  partitions?: PartitionInfo[];
  partitionParent?: PartitionParentInfo | null;
}

export interface CachedColumnMeta {
  name: string;
  dataType: string;
  isPrimaryKey: boolean;
}

export interface CachedTableMeta {
  schema?: string | null;
  name: string;
  kind: TableKind;
  columns: CachedColumnMeta[];
}

export interface SchemaCache {
  database?: string | null;
  schemas: string[];
  tables: CachedTableMeta[];
  version?: number;
  partial?: boolean;
  error?: string | null;
  tableHashes?: Record<string, string>;
}

export interface CreateTableSpec {
  schema?: string | null;
  name: string;
  columns: ColumnDef[];
  foreignKeys: ForeignKeyDef[];
  indexes: IndexDef[];
  comment?: string | null;
}

export type TableAlterOp =
  | { op: "renameTable"; new_name: string }
  | { op: "addColumn"; column: ColumnDef }
  | { op: "dropColumn"; name: string }
  | { op: "renameColumn"; old_name: string; new_name: string }
  | { op: "alterColumn"; column: ColumnDef }
  | { op: "setColumnComment"; name: string; comment?: string | null; column?: ColumnDef | null }
  | { op: "setTableComment"; comment?: string | null }
  | { op: "addIndex"; index: IndexDef }
  | { op: "dropIndex"; name: string }
  | { op: "addForeignKey"; fk: ForeignKeyDef }
  | { op: "dropForeignKey"; name: string }
  | { op: "setPrimaryKey"; name?: string | null; columns: string[] }
  | { op: "dropPrimaryKey"; name?: string | null }
  | { op: "addUniqueConstraint"; constraint: UniqueConstraintDef }
  | { op: "dropUniqueConstraint"; name: string };

export interface TableAlterSpec {
  schema?: string | null;
  table: string;
  operations: TableAlterOp[];
}

export interface ColumnMeta {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  fkRefTable?: string | null;
  fkRefColumn?: string | null;
  comment?: string | null;
}

export interface QueryResult {
  columns: ColumnMeta[];
  rows: DbValue[][];
  rowsAffected?: number | null;
  totalRows?: number | null;
  totalRowsEstimated?: boolean;
  elapsedMs: number;
  hasMore: boolean;
  message?: string | null;
  resultId?: string | null;
  /** Row identity of a table page (`null` for ad-hoc query results). */
  rowIdentityMode?: RowIdentityMode | null;
  /** Key columns for `primaryKey` / `uniqueKey`. */
  rowIdentityColumns?: string[];
  /** Physical row ids parallel to `rows` (`hiddenRowId` only; never part of `columns`). */
  rowLocators?: DbValue[] | null;
  /** Table constraints could not be read: editing is disabled for this page. */
  metadataWarning?: string | null;
}

export interface CellRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface ResultRowsPage {
  resultId: string;
  offset: number;
  rows: DbValue[][];
  totalLoaded: number;
  hasMore: boolean;
}

export interface TableCountResult {
  count?: number | null;
  estimated: boolean;
  timedOut: boolean;
  elapsedMs: number;
}

export interface FilterValidationResult {
  valid: boolean;
  error?: string | null;
  position?: number | null;
}

export interface KeysetCursor {
  columns: string[];
  values: DbValue[];
  direction: SortDirection;
}

export interface ColumnSort {
  column: string;
  direction: SortDirection;
}

export interface ColumnFilter {
  column: string;
  expression: string;
}

export interface TableDataRequest {
  schema?: string | null;
  table: string;
  limit: number;
  offset: number;
  sorts: ColumnSort[];
  filters: ColumnFilter[];
  rawWhere?: string | null;
  includeTotalCount: boolean;
  countMode?: CountMode;
  keysetCursor?: KeysetCursor | null;
}

export interface ExecuteScriptRequest {
  sessionId: string;
  executionId: string;
  sql: string;
  mode: QueryExecutionMode;
  cursorOffset?: number | null;
  maxRowsPerResult?: number | null;
  confirmDangerous: boolean;
}

export type QueryExecutionEvent =
  | {
      event: "statementStarted";
      data: { statement_index: number; sql_preview: string; start_line: number };
    }
  | {
      event: "resultSetReady";
      data: {
        statement_index: number;
        result_set_index: number;
        result: QueryResult;
        /** `fetchMoreResultRows` works: false for statements that may write (it re-runs them). */
        can_load_more: boolean;
      };
    }
  | {
      event: "message";
      data: {
        statement_index: number;
        text: string;
        elapsed_ms: number;
        rows_affected?: number | null;
      };
    }
  | {
      event: "statementError";
      data: {
        statement_index: number;
        message: string;
        line?: number | null;
        col?: number | null;
      };
    }
  | {
      event: "finished";
      data: { total_elapsed_ms: number; statements_executed: number; cancelled: boolean };
    };

export interface ExplainResult {
  format: string;
  plan: string;
  elapsedMs: number;
}

export interface DangerWarning {
  kind: string;
  statementPreview: string;
  line: number;
  reason: string;
  targetObject?: string | null;
}

export interface DangerCheckResult {
  isDangerous: boolean;
  warnings: DangerWarning[];
}

export interface RowInsert {
  clientRowId: string;
  values: Record<string, DbValue>;
}

export interface RowUpdate {
  /** Match values used in WHERE: key columns, or original values (no-PK modes). */
  primaryKey: Record<string, DbValue>;
  changes: Record<string, DbValue>;
  /** UI row key, echoed back in `AFFECTED_ROWS_MISMATCH`. */
  rowKey?: string | null;
  /** Physical row id (`hiddenRowId` mode). */
  rowLocator?: DbValue | null;
  /** Rows this statement must affect (default 1); set after "apply to all N rows". */
  expectedRows?: number | null;
}

export interface RowDelete {
  primaryKey: Record<string, DbValue>;
  rowKey?: string | null;
  rowLocator?: DbValue | null;
  expectedRows?: number | null;
}

export interface TableChangeSet {
  schema?: string | null;
  table: string;
  /** Key columns (primary / unique / virtual key). */
  primaryKeyColumns: string[];
  inserts: RowInsert[];
  updates: RowUpdate[];
  deletes: RowDelete[];
  identityMode?: RowIdentityMode;
  /** Column name → declared type (decides which columns may appear in WHERE). */
  columnTypes?: Record<string, string>;
}

/** Locates the single row a Cell Inspector read targets (same rules as changesets). */
export interface RowLocator {
  mode: RowIdentityMode;
  matchValues: Record<string, DbValue>;
  rowLocator?: DbValue | null;
  columnTypes: Record<string, string>;
}

export interface ChangesetPreview {
  statements: string[];
  fullScript: string;
  warnings: string[];
}

export interface ChangesetCommitResult {
  statementsExecuted: number;
  totalRowsAffected: number;
  elapsedMs: number;
}

export interface IoProgressEvent {
  jobId: string;
  rowsProcessed: number;
  bytesProcessed: number;
  totalBytes?: number | null;
  elapsedMs: number;
  status: IoJobStatus;
  message?: string | null;
  error?: string | null;
}

export interface ExportRequest {
  jobId: string;
  sessionId: string;
  format: ExportFormat;
  outputPath: string;
  schema?: string | null;
  table?: string | null;
  customSql?: string | null;
  batchSize: number;
  includeHeaders: boolean;
  includeDdl?: boolean;
}

export interface SchemaDumpTable {
  schema?: string | null;
  name: string;
  isView?: boolean;
}

export interface SchemaDumpRequest {
  jobId: string;
  sessionId: string;
  outputPath: string;
  tables: SchemaDumpTable[];
  includeDdl: boolean;
  includeData: boolean;
  batchSize: number;
}

export interface ImportColumnMapping {
  sourceColumn: string;
  targetColumn: string;
  skip: boolean;
}

export interface ImportPreview {
  sourceColumns: string[];
  sampleRows: string[][];
  totalFileBytes: number;
}

export interface ImportRequest {
  jobId: string;
  sessionId: string;
  filePath: string;
  format: ImportFormat;
  schema?: string | null;
  targetTable: string;
  mappings: ImportColumnMapping[];
  batchSize: number;
  truncateBeforeImport: boolean;
  /** All or nothing: a failed import leaves the table as it was (default true). */
  useTransaction?: boolean;
  /** Optional CSV delimiter character (default ","). */
  delimiter?: string | null;
  /** Optional text encoding name (e.g. "utf-8", "windows-1252", "shift_jis"). */
  encoding?: string | null;
  /** Treat empty CSV strings as SQL NULL (default true). */
  treatEmptyAsNull?: boolean;
  /** Conflict/key columns for upsert mode (empty = normal INSERT). */
  conflictColumns?: string[];
}

export interface SqlFileRunRequest {
  jobId: string;
  sessionId: string;
  filePath: string;
  stopOnError: boolean;
  /** Required on a Production connection. */
  confirmProduction?: boolean;
}

export interface NativeBackupToolInfo {
  name: string;
  available: boolean;
  path?: string | null;
}

export interface NativeBackupRequest {
  jobId: string;
  connectionId: string;
  operation: "backup" | "restore";
  database: string;
  outputPath: string;
  pgFormat?: "custom" | "plain" | "dir" | null;
  schemaOnly: boolean;
  confirmedProd?: boolean;
}

export interface NativeBackupLogEvent {
  jobId: string;
  line: string;
  isStderr: boolean;
  finished: boolean;
  exitCode?: number | null;
}

export interface QueryHistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  database?: string | null;
  sql: string;
  executedAt: string;
  durationMs: number;
  rowsAffected?: number | null;
  success: boolean;
  errorMessage?: string | null;
}

export interface SavedScript {
  id: string;
  name: string;
  folder?: string | null;
  connectionId?: string | null;
  sql: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceTabDraft {
  tabId: string;
  connectionId?: string | null;
  title: string;
  sql: string;
  updatedAt: string;
}

export interface AuditLogRecord {
  id: string;
  timestamp: string;
  connectionName: string;
  environment: string;
  action: string;
  summary: string;
  sqlPreview: string;
  status: string;
  detail?: string | null;
}

export interface SavedDiagramData {
  id: string;
  connectionId: string;
  name: string;
  savedAt: string;
  payloadJson: string;
}

export interface AiChatMessage {
  role: string;
  content: string;
}

export interface AiChatRequest {
  provider: string;
  endpoint: string;
  model: string;
  messages: AiChatMessage[];
  apiKeyOverride?: string | null;
}

export interface AiChatResponse {
  content: string;
}

export interface GlobalDataSearchRequest {
  sessionId: string;
  executionId: string;
  schema?: string | null;
  query: string;
  maxTables?: number | null;
  maxHitsPerTable?: number | null;
}

export interface GlobalDataSearchHit {
  schema?: string | null;
  table: string;
  column: string;
  matchedValue: string;
  matchCount: number;
}

export type GlobalSearchEvent =
  | { event: "progress"; data: { scanned: number; total: number; table: string } }
  | { event: "hit"; data: GlobalDataSearchHit }
  | { event: "done"; data: { scanned: number; hits: number; cancelled: boolean } };

export interface RedisKeyInfo {
  key: string;
  keyType: RedisKeyType;
  ttl: number;
  size?: number | null;
}

export interface RedisKeyTreeNode {
  segment: string;
  fullPath: string;
  isLeaf: boolean;
  keyCount: number;
  children: RedisKeyTreeNode[];
}

export type RedisValuePayload =
  | { kind: "string"; data: string }
  | { kind: "hash"; data: [string, string][] }
  | { kind: "list"; data: string[] }
  | { kind: "set"; data: string[] }
  | { kind: "zSet"; data: [string, number][] };

export interface RedisKeyDetail {
  info: RedisKeyInfo;
  value: RedisValuePayload;
  /** Set when the value shown is partial / lossy: the editor must stay read-only. */
  readOnlyReason?: string | null;
}

export interface MongoCollectionInfo {
  database: string;
  name: string;
  documentCount?: number | null;
  sizeBytes?: number | null;
}

export interface MongoQueryRequest {
  database: string;
  collection: string;
  filterJson?: string | null;
  sortJson?: string | null;
  projectionJson?: string | null;
  limit: number;
  skip: number;
  /** Count matches too (default true); pass false when paging the same query. */
  withCount?: boolean;
  /** Shorten long strings / binaries / arrays for list display (default false). */
  preview?: boolean;
}

export interface MongoDocumentsPage {
  documents: string[];
  totalCount?: number | null;
  elapsedMs: number;
}

// ============================================================================
// Typed IPC Commands wrapper
// ============================================================================

export const api = {
  // Connections & Folders
  listConnections: () => invoke<ConnectionConfig[]>("list_connections"),
  saveConnection: (config: ConnectionConfig) =>
    invoke<ConnectionConfig>("save_connection", { config }),
  deleteConnection: (connectionId: string) =>
    invoke<void>("delete_connection", { connectionId }),
  listFolders: () => invoke<ConnectionFolder[]>("list_folders"),
  saveFolder: (folder: ConnectionFolder) => invoke<ConnectionFolder>("save_folder", { folder }),
  deleteFolder: (folderId: string) => invoke<void>("delete_folder", { folderId }),
  parseUri: (uri: string) => invoke<ParsedConnectionUri>("parse_uri", { uri }),
  trustSshHostKey: (info: SshHostKeyInfo) => invoke<void>("trust_ssh_host_key", { info }),
  testConnection: (config: ConnectionConfig) =>
    invoke<ConnectionTestResult>("test_connection", { config }),
  connectSession: (connectionId: string) =>
    invoke<ActiveSessionInfo>("connect_session", { connectionId }),
  disconnectSession: (sessionId: string) =>
    invoke<void>("disconnect_session", { sessionId }),
  switchSessionDatabase: (sessionId: string, database: string) =>
    invoke<ActiveSessionInfo>("switch_session_database", { sessionId, database }),
  pingSession: (sessionId: string) => invoke<boolean>("ping_session", { sessionId }),
  reconnectSession: (sessionId: string) =>
    invoke<ActiveSessionInfo>("reconnect_session", { sessionId }),
  listSshConfigHosts: () => invoke<SshConfigHost[]>("list_ssh_config_hosts"),
  listActiveSessions: () => invoke<ActiveSessionInfo[]>("list_active_sessions"),

  // Metadata
  listDatabases: (sessionId: string) => invoke<DatabaseInfo[]>("list_databases", { sessionId }),
  listSchemas: (sessionId: string, database?: string | null) =>
    invoke<SchemaInfo[]>("list_schemas", { sessionId, database: database ?? null }),
  listTables: (sessionId: string, database?: string | null, schema?: string | null) =>
    invoke<TableSummary[]>("list_tables", {
      sessionId,
      database: database ?? null,
      schema: schema ?? null,
    }),
  listTriggers: (sessionId: string, database?: string | null, schema?: string | null) =>
    invoke<TriggerDef[]>("list_triggers", {
      sessionId,
      database: database ?? null,
      schema: schema ?? null,
    }),
  listRoutines: (sessionId: string, database?: string | null, schema?: string | null) =>
    invoke<RoutineDef[]>("list_routines", {
      sessionId,
      database: database ?? null,
      schema: schema ?? null,
    }),
  listSequences: (sessionId: string, database?: string | null, schema?: string | null) =>
    invoke<SequenceDef[]>("list_sequences", {
      sessionId,
      database: database ?? null,
      schema: schema ?? null,
    }),
  listTypes: (sessionId: string, database?: string | null, schema?: string | null) =>
    invoke<TypeDef[]>("list_types", {
      sessionId,
      database: database ?? null,
      schema: schema ?? null,
    }),
  getTableStructure: (sessionId: string, schema: string | null, table: string) =>
    invoke<TableStructure>("get_table_structure", { sessionId, schema, table }),
  listReferencingTables: (sessionId: string, schema: string | null, table: string) =>
    invoke<TableRef[]>("list_referencing_tables", { sessionId, schema, table }),
  getDdl: (sessionId: string, objectType: string, schema: string | null, name: string) =>
    invoke<string>("get_ddl", { sessionId, objectType, schema, name }),
  getSchemaCache: (sessionId: string, database?: string | null, forceRefresh = false) =>
    invoke<SchemaCache>("get_schema_cache", {
      sessionId,
      database: database ?? null,
      forceRefresh,
    }),

  // Queries & Execution
  executeScript: (
    request: ExecuteScriptRequest,
    onEvent: (event: QueryExecutionEvent) => void,
  ) => {
    const channel = new Channel<QueryExecutionEvent>();
    channel.onmessage = onEvent;
    return invoke<void>("execute_script", { request, onEvent: channel });
  },
  getResultRows: (resultId: string, offset: number, limit: number) =>
    invoke<ResultRowsPage>("get_result_rows", { resultId, offset, limit }),
  fetchMoreResultRows: (resultId: string, additionalRows: number) =>
    invoke<ResultRowsPage>("fetch_more_result_rows", { resultId, additionalRows }),
  releaseResult: (resultId: string) => invoke<boolean>("release_result", { resultId }),
  copyResultRange: (
    resultId: string,
    ranges: CellRange[],
    format: CopyFormat,
    tableName?: string | null,
  ) =>
    invoke<string>("copy_result_range", {
      resultId,
      ranges,
      format,
      tableName: tableName ?? null,
    }),
  queryTablePage: (sessionId: string, executionId: string, request: TableDataRequest) =>
    invoke<QueryResult>("query_table_page", { sessionId, executionId, request }),
  countTableRows: (
    sessionId: string,
    schema: string | null,
    table: string,
    filters: ColumnFilter[],
    exact: boolean,
    timeoutMs = 3000,
    rawWhere?: string | null,
  ) =>
    invoke<TableCountResult>("count_table_rows", {
      sessionId,
      schema,
      table,
      filters,
      exact,
      timeoutMs,
      rawWhere: rawWhere ?? null,
    }),
  validateFilterExpression: (expression: string) =>
    invoke<FilterValidationResult>("validate_filter_expression", { expression }),
  cancelExecution: (executionId: string) =>
    invoke<boolean>("cancel_execution", { executionId }),
  explainQuery: (sessionId: string, executionId: string, sql: string) =>
    invoke<ExplainResult>("explain_query", { sessionId, executionId, sql }),
  formatSqlText: (sql: string) => invoke<string>("format_sql_text", { sql }),
  checkSqlSafety: (sessionId: string, sql: string) =>
    invoke<DangerCheckResult>("check_sql_safety", { sessionId, sql }),
  fetchFullCell: (
    sessionId: string,
    schema: string | null,
    table: string,
    column: string,
    locator: RowLocator,
  ) =>
    invoke<CellInspectorPayload>("fetch_full_cell", {
      sessionId,
      schema,
      table,
      column,
      locator,
    }),

  // Changeset Data Editing
  previewChangeset: (sessionId: string, changeset: TableChangeSet) =>
    invoke<ChangesetPreview>("preview_changeset", { sessionId, changeset }),
  commitChangeset: (sessionId: string, changeset: TableChangeSet, confirmedProd = false) =>
    invoke<ChangesetCommitResult>("commit_changeset", { sessionId, changeset, confirmedProd }),

  // Manual transactions (multi-engine SQL)
  getTransactionState: (sessionId: string) =>
    invoke<TransactionState>("get_transaction_state", { sessionId }),
  beginTransaction: (sessionId: string) =>
    invoke<TransactionState>("begin_transaction", { sessionId }),
  commitTransaction: (sessionId: string) =>
    invoke<TransactionState>("commit_transaction", { sessionId }),
  rollbackTransaction: (sessionId: string) =>
    invoke<TransactionState>("rollback_transaction", { sessionId }),
  setAutoCommit: (sessionId: string, autoCommit: boolean) =>
    invoke<TransactionState>("set_auto_commit", { sessionId, autoCommit }),

  // Schema / DDL
  previewCreateTable: (sessionId: string, spec: CreateTableSpec) =>
    invoke<string[]>("preview_create_table", { sessionId, spec }),
  previewAlterTable: (sessionId: string, spec: TableAlterSpec) =>
    invoke<string[]>("preview_alter_table", { sessionId, spec }),
  applyDdlStatements: (sessionId: string, statements: string[], confirmedProd = false) =>
    invoke<number>("apply_ddl_statements", { sessionId, statements, confirmedProd }),
  truncateTable: (
    sessionId: string,
    schema: string | null,
    table: string,
    confirmedProd = false,
  ) => invoke<void>("truncate_table", { sessionId, schema, table, confirmedProd }),
  dropTable: (
    sessionId: string,
    schema: string | null,
    table: string,
    confirmedProd = false,
  ) => invoke<void>("drop_table", { sessionId, schema, table, confirmedProd }),
  dropView: (
    sessionId: string,
    schema: string | null,
    name: string,
    materialized = false,
    confirmedProd = false,
  ) => invoke<void>("drop_view", { sessionId, schema, name, materialized, confirmedProd }),
  createSchema: (sessionId: string, name: string) =>
    invoke<void>("create_schema", { sessionId, name }),
  dropSchema: (sessionId: string, name: string, confirmedProd = false) =>
    invoke<void>("drop_schema", { sessionId, name, confirmedProd }),
  createDatabase: (sessionId: string, name: string) =>
    invoke<void>("create_database", { sessionId, name }),
  dropDatabase: (sessionId: string, name: string, confirmedProd = false) =>
    invoke<void>("drop_database", { sessionId, name, confirmedProd }),
  duplicateTable: (
    sessionId: string,
    schema: string | null,
    sourceTable: string,
    targetTable: string,
    includeData: boolean,
  ) =>
    invoke<void>("duplicate_table", {
      sessionId,
      schema,
      sourceTable,
      targetTable,
      includeData,
    }),

  // Streaming I/O
  exportData: (request: ExportRequest, onProgress: (evt: IoProgressEvent) => void) => {
    const channel = new Channel<IoProgressEvent>();
    channel.onmessage = onProgress;
    return invoke<IoProgressEvent>("export_data", { request, onProgress: channel });
  },
  exportSchemaDump: (request: SchemaDumpRequest, onProgress: (evt: IoProgressEvent) => void) => {
    const channel = new Channel<IoProgressEvent>();
    channel.onmessage = onProgress;
    return invoke<IoProgressEvent>("export_schema_dump", { request, onProgress: channel });
  },
  previewImport: (filePath: string, format: ImportFormat, maxRows = 20) =>
    invoke<ImportPreview>("preview_import", { filePath, format, maxRows }),
  importData: (
    request: ImportRequest,
    onProgress: (evt: IoProgressEvent) => void,
    confirmedProd = false,
  ) => {
    const channel = new Channel<IoProgressEvent>();
    channel.onmessage = onProgress;
    return invoke<IoProgressEvent>("import_data", {
      request,
      confirmedProd,
      onProgress: channel,
    });
  },
  runSqlFile: (request: SqlFileRunRequest, onProgress: (evt: IoProgressEvent) => void) => {
    const channel = new Channel<IoProgressEvent>();
    channel.onmessage = onProgress;
    return invoke<IoProgressEvent>("run_sql_file", { request, onProgress: channel });
  },
  pickOpenFile: (filterName?: string | null, extensions?: string[] | null) =>
    invoke<string | null>("pick_open_file", {
      filterName: filterName ?? null,
      extensions: extensions ?? null,
    }),
  pickSaveFile: (
    defaultFileName?: string | null,
    filterName?: string | null,
    extensions?: string[] | null,
  ) =>
    invoke<string | null>("pick_save_file", {
      defaultFileName: defaultFileName ?? null,
      filterName: filterName ?? null,
      extensions: extensions ?? null,
    }),
  writeExportFile: (outputPath: string, content: string, isBase64 = false) =>
    invoke<void>("write_export_file", { outputPath, content, isBase64 }),
  readTextFile: (filePath: string) => invoke<string>("read_text_file", { filePath }),

  // Redis & MongoDB
  redisScanKeyTree: (sessionId: string, pattern = "*", count = 500) =>
    invoke<RedisKeyTreeNode[]>("redis_scan_key_tree", { sessionId, pattern, count }),
  redisGetKey: (sessionId: string, key: string) =>
    invoke<RedisKeyDetail>("redis_get_key", { sessionId, key }),
  redisSetKey: (
    sessionId: string,
    key: string,
    value: RedisValuePayload,
    ttlSeconds?: number | null,
  ) => invoke<void>("redis_set_key", { sessionId, key, value, ttlSeconds: ttlSeconds ?? null }),
  redisDeleteKey: (sessionId: string, key: string, confirmedProd = false) =>
    invoke<number>("redis_delete_key", { sessionId, key, confirmedProd }),
  redisSelectDb: (sessionId: string, dbIndex: number) =>
    invoke<void>("redis_select_db", { sessionId, dbIndex }),
  mongoListCollections: (sessionId: string, database: string) =>
    invoke<MongoCollectionInfo[]>("mongo_list_collections", { sessionId, database }),
  mongoFindDocuments: (sessionId: string, request: MongoQueryRequest) =>
    invoke<MongoDocumentsPage>("mongo_find_documents", { sessionId, request }),
  mongoInsertDocument: (
    sessionId: string,
    database: string,
    collection: string,
    documentJson: string,
  ) =>
    invoke<string>("mongo_insert_document", { sessionId, database, collection, documentJson }),
  mongoReplaceDocument: (
    sessionId: string,
    database: string,
    collection: string,
    idJson: string,
    documentJson: string,
  ) =>
    invoke<number>("mongo_replace_document", {
      sessionId,
      database,
      collection,
      idJson,
      documentJson,
    }),
  mongoDeleteDocument: (
    sessionId: string,
    database: string,
    collection: string,
    idJson: string,
    confirmedProd = false,
  ) =>
    invoke<number>("mongo_delete_document", {
      sessionId,
      database,
      collection,
      idJson,
      confirmedProd,
    }),
  mongoRunCommand: (
    sessionId: string,
    database: string,
    commandJson: string,
    confirmedProd = false,
  ) => invoke<string>("mongo_run_command", { sessionId, database, commandJson, confirmedProd }),
  searchDatabaseData: (
    request: GlobalDataSearchRequest,
    onEvent: (event: GlobalSearchEvent) => void,
  ) => {
    const channel = new Channel<GlobalSearchEvent>();
    channel.onmessage = onEvent;
    return invoke<void>("search_database_data", { request, onEvent: channel });
  },

  // History, Scripts & Drafts
  listQueryHistory: (search?: string | null, connectionId?: string | null, limit = 200) =>
    invoke<QueryHistoryEntry[]>("list_query_history", {
      search: search ?? null,
      connectionId: connectionId ?? null,
      limit,
    }),
  clearQueryHistory: () => invoke<void>("clear_query_history"),
  listSavedScripts: () => invoke<SavedScript[]>("list_saved_scripts"),
  saveScript: (script: SavedScript) => invoke<SavedScript>("save_script", { script }),
  deleteSavedScript: (scriptId: string) => invoke<void>("delete_saved_script", { scriptId }),
  listWorkspaceDrafts: () => invoke<WorkspaceTabDraft[]>("list_workspace_drafts"),
  saveWorkspaceDraft: (draft: WorkspaceTabDraft) =>
    invoke<void>("save_workspace_draft", { draft }),
  deleteWorkspaceDraft: (tabId: string) => invoke<void>("delete_workspace_draft", { tabId }),

  // Audit Logs, Saved ER Diagrams & Starred History (SQLite)
  listAuditLogs: (limit = 500) => invoke<AuditLogRecord[]>("list_audit_logs", { limit }),
  recordAuditLog: (entry: AuditLogRecord) => invoke<AuditLogRecord>("record_audit_log", { entry }),
  clearAuditLogs: () => invoke<void>("clear_audit_logs"),
  listSavedDiagrams: (connectionId?: string | null) =>
    invoke<SavedDiagramData[]>("list_saved_diagrams", { connectionId: connectionId ?? null }),
  saveDiagram: (diagram: SavedDiagramData) => invoke<SavedDiagramData>("save_diagram", { diagram }),
  deleteSavedDiagram: (diagramId: string) => invoke<void>("delete_saved_diagram", { diagramId }),
  listStarredHistory: () => invoke<string[]>("list_starred_history"),
  toggleStarredHistory: (historyId: string, starred: boolean) =>
    invoke<void>("toggle_starred_history", { historyId, starred }),

  // AI Assistant Proxy & Keychain API Key
  saveAiApiKey: (apiKey: string) => invoke<void>("save_ai_api_key", { apiKey }),
  hasAiApiKey: () => invoke<boolean>("has_ai_api_key"),
  deleteAiApiKey: () => invoke<void>("delete_ai_api_key"),
  aiChatCompletion: (request: AiChatRequest) =>
    invoke<AiChatResponse>("ai_chat_completion", { request }),

  // Native Backup & Restore CLI Runner (P3-08)
  detectNativeBackupTools: () =>
    invoke<NativeBackupToolInfo[]>("detect_native_backup_tools"),
  runNativeBackupRestore: (
    request: NativeBackupRequest,
    onLog: (evt: NativeBackupLogEvent) => void,
  ) => {
    const channel = new Channel<NativeBackupLogEvent>();
    channel.onmessage = onLog;
    return invoke<number>("run_native_backup_restore", {
      request,
      onLog: channel,
    });
  },
};
