import { Check, Copy, DatabaseBackup, FileCode2, ShieldAlert, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select } from "../components/ui/primitives";
import type { ConnectionConfig } from "../lib/bindings";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";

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
): { backup: string; restore: string; notes: string[] } {
  const host = conn.host || "localhost";
  const port = conn.port;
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
        notes: [
          "Password is omitted from CLI arguments for security; pg_dump/pg_restore will prompt or read PGPASSWORD / ~/.pgpass.",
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
        notes: [
          "Keep -p without an inline password so MySQL prompts securely without leaking secrets in shell history.",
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
        notes: ["Add --gzip to compress BSON archives on disk."],
      };
    }
    case "mssql": {
      const target = out.endsWith(".bak") ? out : `${out}.bak`;
      return {
        backup: `sqlcmd -S ${shellQuote(`${host},${port}`)} -U ${shellQuote(user)} -Q "BACKUP DATABASE [${db}] TO DISK = N'${target}' WITH COMPRESSION, STATS = 10"`,
        restore: `sqlcmd -S ${shellQuote(`${host},${port}`)} -U ${shellQuote(user)} -Q "RESTORE DATABASE [${db}] FROM DISK = N'${target}' WITH REPLACE, STATS = 10"`,
        notes: ["Backup path is relative to the SQL Server host filesystem."],
      };
    }
    case "duckDb": {
      const src = conn.filePath || db;
      return {
        backup: `duckdb ${shellQuote(src)} -c "EXPORT DATABASE '${out}' (FORMAT PARQUET);"`,
        restore: `duckdb ${shellQuote(src)} -c "IMPORT DATABASE '${out}';"`,
        notes: ["DuckDB EXPORT DATABASE writes schema.sql, load.sql, and Parquet data files."],
      };
    }
    case "clickHouse": {
      return {
        backup: `clickhouse-client --host ${shellQuote(host)} --port ${port} --user ${shellQuote(user)} --query "BACKUP DATABASE ${db} TO Disk('backups', '${out}.zip')"`,
        restore: `clickhouse-client --host ${shellQuote(host)} --port ${port} --user ${shellQuote(user)} --query "RESTORE DATABASE ${db} FROM Disk('backups', '${out}.zip')"`,
        notes: ["Requires a configured backup disk in ClickHouse server config."],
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

  const connections = useConnectionStore((s) => s.connections);
  const sessions = useConnectionStore((s) => s.activeSessions);

  const conn = target ? connections.find((c) => c.id === target.connectionId) : undefined;
  const session = target ? sessions[target.sessionId] : undefined;

  const [dbName, setDbName] = useState("");
  const [outputPath, setOutputPath] = useState("");
  const [pgFormat, setPgFormat] = useState<"custom" | "plain" | "dir">("custom");
  const [schemaOnly, setSchemaOnly] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"backup" | "restore" | null>(null);

  const effectiveDb = dbName || session?.database || conn?.database || "database";
  const effectiveOut = outputPath || `backup_${effectiveDb}_${new Date().toISOString().slice(0, 10)}`;

  const commands = useMemo(() => {
    if (!conn) return null;
    return buildCommands(conn, effectiveDb, effectiveOut, pgFormat, schemaOnly);
  }, [conn, effectiveDb, effectiveOut, pgFormat, schemaOnly]);

  if (!target || !conn || !commands) return null;

  const copyText = (key: "backup" | "restore", text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={`Native Backup & Restore CLI — ${conn.name}`}
      description="Copy production-safe native backup/restore CLI commands pre-filled from this connection, or launch the built-in streaming SQL dump."
      className="max-w-2xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="default">{conn.engine}</Badge>
          <Badge variant={conn.environment === "prod" ? "prod" : conn.environment === "staging" ? "staging" : "dev"}>
            {conn.environment.toUpperCase()}
          </Badge>
          <span className="text-muted">
            {conn.filePath ? conn.filePath : `${conn.host}:${conn.port}`}
          </span>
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
              Output File / Directory Prefix
            </label>
            <Input
              value={outputPath}
              onChange={(e) => setOutputPath(e.target.value)}
              placeholder={effectiveOut}
            />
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
          <pre className="overflow-x-auto p-2.5 font-mono text-[11px] text-foreground whitespace-pre-wrap break-all">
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
          <pre className="overflow-x-auto p-2.5 font-mono text-[11px] text-foreground whitespace-pre-wrap break-all">
            {commands.restore}
          </pre>
        </div>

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
            onClick={() => {
              const sid = target.sessionId;
              close();
              openSchemaDumpModal({ sessionId: sid, schema: null });
            }}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            Use Built-In Streaming SQL Dump
          </Button>
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
