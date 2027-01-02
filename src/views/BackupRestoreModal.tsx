import {
  Check,
  Copy,
  DatabaseBackup,
  FileCode2,
  FolderOpen,
  Loader2,
  Play,
  ShieldAlert,
  Square,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select } from "../components/ui/primitives";
import {
  api,
  type ConnectionConfig,
  type DatabaseEngine,
  type NativeBackupLogEvent,
  type NativeBackupToolInfo,
} from "../lib/bindings";
import { errorText } from "../lib/format";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";

function defaultPortForEngine(engine: DatabaseEngine): number {
  switch (engine) {
    case "postgres":
      return 5432;
    case "mySql":
      return 3306;
    case "mssql":
      return 1433;
    case "oracle":
      return 1521;
    case "mongoDb":
      return 27017;
    case "redis":
      return 6379;
    default:
      return 0;
  }
}

function shellQuote(val: string): string {
  if (!val) return "''";
  if (/^[a-zA-Z0-9._/@:+-]+$/.test(val)) return val;
  return `'${val.replaceAll("'", "'\\''")}'`;
}

function buildCommands(
  conn: ConnectionConfig,
  databaseOverride: string,
  outputPath: string,
  format: "custom" | "plain" | "dir",
  schemaOnly: boolean,
): { backup: string; restore: string; notes: string[]; backupTool?: string; restoreTool?: string } {
  const host = conn.host || "localhost";
  const port = conn.port ?? defaultPortForEngine(conn.engine);
  const user = conn.username || "postgres";
  const db = databaseOverride.trim() || conn.database || "database";
  const out = outputPath.trim() || `backup_${db}`;

  switch (conn.engine) {
    case "postgres": {
      const fmtFlag = format === "custom" ? "-Fc" : format === "dir" ? "-Fd" : "-Fp";
      const ext = format === "custom" ? ".dump" : format === "dir" ? "" : ".sql";
      const target = out.endsWith(ext) || !ext ? out : `${out}${ext}`;
      const schemaFlag = schemaOnly ? " --schema-only" : "";
      const backup = `pg_dump -h ${shellQuote(host)} -p ${port} -U ${shellQuote(user)} ${fmtFlag}${schemaFlag} -f ${shellQuote(target)} ${shellQuote(db)}`;
      const restore =
        format === "plain"
          ? `psql -h ${shellQuote(host)} -p ${port} -U ${shellQuote(user)} -d ${shellQuote(db)} -f ${shellQuote(target)}`
          : `pg_restore -h ${shellQuote(host)} -p ${port} -U ${shellQuote(user)} -d ${shellQuote(db)} --clean --if-exists ${shellQuote(target)}`;
      return {
        backup,
        restore,
        backupTool: "pg_dump",
        restoreTool: format === "plain" ? "psql" : "pg_restore",
        notes: [
          "Password is injected exclusively via PGPASSWORD environment variable when run natively — never placed on the command line.",
          "Custom format (-Fc) supports parallel restore (-j 4) and selective table restoration.",
        ],
      };
    }
    case "mySql": {
      const target = out.endsWith(".sql") ? out : `${out}.sql`;
      const schemaFlag = schemaOnly ? " --no-data" : " --single-transaction --routines --triggers";
      return {
        backup: `mysqldump -h ${shellQuote(host)} -P ${port} -u ${shellQuote(user)} -p${schemaFlag} ${shellQuote(db)} > ${shellQuote(target)}`,
        restore: `mysql -h ${shellQuote(host)} -P ${port} -u ${shellQuote(user)} -p ${shellQuote(db)} < ${shellQuote(target)}`,
        backupTool: "mysqldump",
        restoreTool: "mysql",
        notes: [
          "When run natively, the password is passed via MYSQL_PWD environment variable without leaking secrets in process arguments.",
        ],
      };
    }
    case "sqlite": {
      const src = conn.filePath || db;
      const target = out.endsWith(".db") || out.endsWith(".sqlite") ? out : `${out}.sqlite`;
      return {
        backup: schemaOnly
          ? `sqlite3 ${shellQuote(src)} ".schema" > ${shellQuote(`${out}.sql`)}`
          : `sqlite3 ${shellQuote(src)} ".backup '${target.replaceAll("'", "''")}'"`,
        restore: schemaOnly
          ? `sqlite3 ${shellQuote(src)} < ${shellQuote(`${out}.sql`)}`
          : `sqlite3 ${shellQuote(src)} ".restore '${target.replaceAll("'", "''")}'"`,
        backupTool: "sqlite3",
        restoreTool: "sqlite3",
        notes: [
          "Using `.backup` safely copies WAL-mode SQLite databases online without corrupting concurrent writers.",
        ],
      };
    }
    case "mongoDb": {
      return {
        backup: `mongodump --host ${shellQuote(host)} --port ${port} --db ${shellQuote(db)} --out ${shellQuote(out)}${
          conn.username ? ` --username ${shellQuote(user)}` : ""
        }`,
        restore: `mongorestore --host ${shellQuote(host)} --port ${port} --db ${shellQuote(db)} ${shellQuote(`${out}/${db}`)}${
          conn.username ? ` --username ${shellQuote(user)}` : ""
        }`,
        backupTool: "mongodump",
        restoreTool: "mongorestore",
        notes: ["Add --gzip to compress BSON archives on disk."],
      };
    }
    case "mssql": {
      const target = out.endsWith(".bak") ? out : `${out}.bak`;
      return {
        backup: `sqlcmd -S ${shellQuote(`${host},${port}`)} -U ${shellQuote(user)} -Q "BACKUP DATABASE [${db.replaceAll("]", "]]")}] TO DISK = N'${target.replaceAll("'", "''")}' WITH COMPRESSION, STATS = 10"`,
        restore: `sqlcmd -S ${shellQuote(`${host},${port}`)} -U ${shellQuote(user)} -Q "RESTORE DATABASE [${db.replaceAll("]", "]]")}] FROM DISK = N'${target.replaceAll("'", "''")}' WITH REPLACE, STATS = 10"`,
        notes: ["Backup path is relative to the SQL Server host filesystem."],
      };
    }
    default: {
      return {
        backup: `# Use native engine backup utility for ${conn.engine} (${host}:${port}/${db})`,
        restore: `# Use native engine restore utility for ${conn.engine}`,
        notes: ["For portable SQL dumps, use the built-in Streaming Schema & Data Dump tool."],
      };
    }
  }
}

export function BackupRestoreModal() {
  const target = useUiStore((s) => s.backupRestoreTarget);
  const close = useUiStore((s) => s.closeBackupRestoreModal);
  const openSchemaDumpModal = useUiStore((s) => s.openSchemaDumpModal);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);

  const connections = useConnectionStore((s) => s.connections);
  const sessions = useConnectionStore((s) => s.activeSessions);

  const conn = target ? connections.find((c) => c.id === target.connectionId) : undefined;
  const session = target ? sessions[target.sessionId] : undefined;

  const [dbName, setDbName] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [pgFormat, setPgFormat] = useState<"custom" | "plain" | "dir">("custom");
  const [schemaOnly, setSchemaOnly] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"backup" | "restore" | null>(null);
  const [tools, setTools] = useState<NativeBackupToolInfo[]>([]);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [logs, setLogs] = useState<NativeBackupLogEvent[]>([]);

  useEffect(() => {
    if (!target) return;
    setLogs([]);
    void api
      .detectNativeBackupTools()
      .then(setTools)
      .catch(() => setTools([]));
  }, [target]);

  const effectiveDb = dbName || session?.database || conn?.database || "database";
  const effectiveOut = outputPath || `backup_${effectiveDb}_${new Date().toISOString().slice(0, 10)}`;

  const commands = useMemo(() => {
    if (!conn) return null;
    return buildCommands(conn, effectiveDb, effectiveOut, pgFormat, schemaOnly);
  }, [conn, effectiveDb, effectiveOut, pgFormat, schemaOnly]);

  if (!target || !conn || !commands) return null;

  const backupToolInfo = commands.backupTool
    ? tools.find((t) => t.name === commands.backupTool)
    : undefined;
  const restoreToolInfo = commands.restoreTool
    ? tools.find((t) => t.name === commands.restoreTool)
    : undefined;

  const copyText = (key: "backup" | "restore", text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const handleBrowseSave = async () => {
    const ext =
      conn.engine === "postgres" && pgFormat === "custom"
        ? "dump"
        : conn.engine === "sqlite"
          ? "sqlite"
          : "sql";
    const chosen = await api.pickSaveFile(`${effectiveDb}_backup.${ext}`, "Backup File", [
      ext,
      "sql",
      "dump",
    ]);
    if (chosen) setOutputPath(chosen);
  };

  const runNative = async (operation: "backup" | "restore", confirmedProd = false) => {
    if (!outputPath.trim()) {
      pushToast({
        kind: "warning",
        title: "Choose an absolute file path first",
        detail: "Click Browse to pick a destination/source file before running natively.",
      });
      return;
    }
    if (operation === "restore" && conn.environment === "prod" && !confirmedProd) {
      requestDangerConfirm({
        title: `Restore database "${effectiveDb}" on Production (${conn.name})?`,
        description: "Restoring will overwrite existing objects and data in the target database.",
        connectionId: conn.id,
        connectionName: conn.name,
        connectionColor: conn.color,
        databaseName: effectiveDb,
        environment: conn.environment,
        readOnly: conn.readOnly,
        requireTypeObject: effectiveDb,
        confirmLabel: "Restore on Production",
        warnings: [
          {
            kind: "RESTORE",
            line: 0,
            reason: `Native restore from ${outputPath} into Production database "${effectiveDb}".`,
            statementPreview: commands.restore,
            targetObject: effectiveDb,
          },
        ],
        onConfirm: () => void runNative("restore", true),
      });
      return;
    }

    const jobId = `native-${operation}-${Date.now()}`;
    setRunningJobId(jobId);
    setLogs([]);
    try {
      await api.runNativeBackupRestore(
        {
          jobId,
          connectionId: conn.id,
          operation,
          database: effectiveDb,
          outputPath: outputPath.trim(),
          pgFormat: conn.engine === "postgres" ? pgFormat : null,
          schemaOnly,
          confirmedProd,
        },
        (evt) => {
          setLogs((prev) => [...prev.slice(-300), evt]);
        },
      );
      pushToast({
        kind: "success",
        title: `Native ${operation} completed`,
        detail: outputPath.trim(),
      });
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Native ${operation} failed`,
        detail: errorText(err),
      });
    } finally {
      setRunningJobId(null);
    }
  };

  const displayPort = conn.port ?? defaultPortForEngine(conn.engine);

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !runningJobId) close();
      }}
      title={`Native Backup & Restore CLI — ${conn.name}`}
      description="Run installed native CLI tools directly with secure env-var credentials, or copy the commands."
      className="max-w-2xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="default">{conn.engine}</Badge>
          <Badge variant={conn.environment === "prod" ? "prod" : conn.environment === "staging" ? "staging" : "dev"}>
            {conn.environment.toUpperCase()}
          </Badge>
          <span className="text-muted">
            {conn.filePath ? conn.filePath : `${conn.host ?? "localhost"}:${displayPort}`}
          </span>
          {backupToolInfo && (
            <Badge variant={backupToolInfo.available ? "success" : "default"}>
              {backupToolInfo.name}: {backupToolInfo.available ? "Found in PATH" : "Not Installed"}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">Database Name</label>
            <Input
              value={dbName}
              onChange={(e) => setDbName(e.target.value)}
              placeholder={effectiveDb}
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">
              Backup / Restore File Path
            </label>
            <div className="flex gap-1">
              <Input
                value={outputPath}
                onChange={(e) => setOutputPath(e.target.value)}
                placeholder={effectiveOut}
                className="flex-1"
              />
              <Button variant="outline" size="xs" onClick={() => void handleBrowseSave()}>
                <FolderOpen className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          {conn.engine === "postgres" && (
            <div className="flex items-center gap-2">
              <span className="text-muted">Format:</span>
              <Select
                size="xs"
                className="w-40"
                value={pgFormat}
                onValueChange={(v) => setPgFormat(v as "custom" | "plain" | "dir")}
                options={[
                  { value: "custom", label: "Custom (-Fc .dump)" },
                  { value: "plain", label: "Plain SQL (-Fp .sql)" },
                  { value: "dir", label: "Directory (-Fd)" },
                ]}
              />
            </div>
          )}
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={schemaOnly}
              onChange={(e) => setSchemaOnly(e.target.checked)}
            />
            <span>Schema / DDL only (no data)</span>
          </label>
        </div>

        {/* Backup Command */}
        <div className="rounded-md border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <DatabaseBackup className="h-3.5 w-3.5 text-primary" />
              Backup Command
            </span>
            <div className="flex items-center gap-1.5">
              {backupToolInfo?.available && (
                <Button
                  variant="primary"
                  size="xs"
                  disabled={Boolean(runningJobId)}
                  onClick={() => void runNative("backup")}
                >
                  {runningJobId ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                  Run Backup
                </Button>
              )}
              <Button
                variant="outline"
                size="xs"
                onClick={() => copyText("backup", commands.backup)}
              >
                {copiedKey === "backup" ? (
                  <Check className="h-3 w-3 text-success" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                Copy
              </Button>
            </div>
          </div>
          <pre className="overflow-x-auto p-2.5 text-[11px] text-foreground whitespace-pre-wrap break-all">
            {commands.backup}
          </pre>
        </div>

        {/* Restore Command */}
        <div className="rounded-md border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <Terminal className="h-3.5 w-3.5 text-amber-500" />
              Restore Command
            </span>
            <div className="flex items-center gap-1.5">
              {restoreToolInfo?.available && !conn.readOnly && (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={Boolean(runningJobId)}
                  onClick={() => void runNative("restore")}
                >
                  <Play className="h-3 w-3" />
                  Run Restore
                </Button>
              )}
              <Button
                variant="outline"
                size="xs"
                onClick={() => copyText("restore", commands.restore)}
              >
                {copiedKey === "restore" ? (
                  <Check className="h-3 w-3 text-success" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                Copy
              </Button>
            </div>
          </div>
          <pre className="overflow-x-auto p-2.5 text-[11px] text-foreground whitespace-pre-wrap break-all">
            {commands.restore}
          </pre>
        </div>

        {/* Live CLI Output */}
        {logs.length > 0 && (
          <div className="rounded-md border border-border bg-background p-2">
            <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-muted">
              <span>Live CLI Output</span>
              {runningJobId && (
                <Button
                  variant="danger"
                  size="xs"
                  onClick={() => void api.cancelExecution(runningJobId)}
                >
                  <Square className="h-3 w-3" /> Cancel
                </Button>
              )}
            </div>
            <div className="max-h-36 overflow-auto text-[10.5px] space-y-0.5">
              {logs.map((entry, idx) => (
                <div
                  key={idx}
                  className={entry.isStderr ? "text-amber-600 dark:text-amber-300" : "text-foreground"}
                >
                  {entry.line}
                </div>
              ))}
            </div>
          </div>
        )}

        {commands.notes.length > 0 && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-foreground space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
              <ShieldAlert className="h-3.5 w-3.5" /> Security & Best Practices
            </div>
            {commands.notes.map((n, i) => (
              <div key={i} className="text-muted">
                • {n}
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between border-t border-border pt-2">
          <Button
            variant="outline"
            size="xs"
            disabled={Boolean(runningJobId)}
            onClick={() => {
              const sid = target.sessionId;
              close();
              openSchemaDumpModal({ sessionId: sid, schema: null });
            }}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            Use Built-In Streaming SQL Dump
          </Button>
          <Button variant="primary" disabled={Boolean(runningJobId)} onClick={close}>
            Done
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
