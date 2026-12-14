import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { CheckCircle2, FolderOpen, Link2, Loader2, Shield, Terminal, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type ConnectionConfig,
  type ConnectionTestResult,
  type DatabaseEngine,
  type EnvironmentTag,
  type SshAuthMethod,
  type SslMode,
} from "../lib/bindings";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import { Button, Input, ModalDialog, Switch } from "../components/ui/primitives";

const ENGINES: { value: DatabaseEngine; label: string; defaultPort: number | null; fileBased?: boolean }[] = [
  { value: "postgres", label: "PostgreSQL", defaultPort: 5432 },
  { value: "mySql", label: "MySQL / MariaDB", defaultPort: 3306 },
  { value: "sqlite", label: "SQLite", defaultPort: null, fileBased: true },
  { value: "mssql", label: "SQL Server (MSSQL)", defaultPort: 1433 },
  { value: "redis", label: "Redis", defaultPort: 6379 },
  { value: "mongoDb", label: "MongoDB", defaultPort: 27017 },
  { value: "duckDb", label: "DuckDB", defaultPort: null, fileBased: true },
  { value: "clickHouse", label: "ClickHouse", defaultPort: 8123 },
];

function createEmptyConnection(): ConnectionConfig {
  const now = new Date().toISOString();
  return {
    id: "",
    name: "",
    folderId: null,
    engine: "postgres",
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    password: "",
    hasPassword: false,
    database: "postgres",
    filePath: null,
    connectionUri: null,
    ssl: {
      mode: "disable",
      caCertPath: null,
      clientCertPath: null,
      clientKeyPath: null,
      acceptInvalidCerts: false,
    },
    sshTunnel: {
      enabled: false,
      host: "",
      port: 22,
      username: "",
      authMethod: "password",
      privateKeyPath: null,
      password: "",
      passphrase: "",
    },
    environment: "dev",
    color: "#10b981",
    readOnly: false,
    redisDb: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function ConnectionModal() {
  const open = useUiStore((s) => s.connectionModalOpen);
  const editing = useUiStore((s) => s.editingConnection);
  const close = useUiStore((s) => s.closeConnectionModal);
  const saveConnection = useConnectionStore((s) => s.saveConnection);

  const [form, setForm] = useState<ConnectionConfig>(createEmptyConnection());
  const [section, setSection] = useState<"general" | "ssl" | "ssh">("general");
  const [uriInput, setUriInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(
        editing
          ? {
              ...editing,
              password: "",
              sshTunnel: editing.sshTunnel ?? createEmptyConnection().sshTunnel,
            }
          : createEmptyConnection(),
      );
      setUriInput("");
      setTestResult(null);
      setError(null);
      setSection("general");
    }
  }, [open, editing]);

  const currentEngineMeta = ENGINES.find((e) => e.value === form.engine);
  const isFileBased = Boolean(currentEngineMeta?.fileBased);

  const handleEngineChange = (engine: DatabaseEngine) => {
    const meta = ENGINES.find((e) => e.value === engine);
    setForm((prev) => ({
      ...prev,
      engine,
      port: meta?.defaultPort ?? null,
    }));
  };

  const handleParseUri = async () => {
    if (!uriInput.trim()) return;
    setError(null);
    try {
      const parsed = await api.parseUri(uriInput);
      setForm((prev) => ({
        ...prev,
        engine: parsed.engine,
        host: parsed.host ?? prev.host,
        port: parsed.port ?? prev.port,
        username: parsed.username ?? prev.username,
        password: parsed.password ?? prev.password,
        database: parsed.database ?? prev.database,
        filePath: parsed.filePath ?? prev.filePath,
        redisDb: parsed.redisDb ?? prev.redisDb,
        ssl: { ...prev.ssl, mode: parsed.sslMode },
        connectionUri: parsed.engine === "mongoDb" ? uriInput : null,
      }));
    } catch (err) {
      setError(String(err));
    }
  };

  const handleBrowseFile = async () => {
    const selected = await openFileDialog({
      multiple: false,
      filters: [{ name: "Database Files", extensions: ["db", "sqlite", "sqlite3", "duckdb", "parquet"] }],
    });
    if (typeof selected === "string") {
      setForm((prev) => ({ ...prev, filePath: selected }));
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await api.testConnection(form);
      setTestResult(res);
    } catch (err) {
      setTestResult({
        success: false,
        latencyMs: 0,
        message: typeof err === "object" && err && "message" in err ? String(err.message) : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!form.name.trim()) {
      setError("Connection name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await saveConnection(form);
      close();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const ssh = form.sshTunnel ?? createEmptyConnection().sshTunnel!;

  return (
    <ModalDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) close();
      }}
      title={editing ? `Edit Connection: ${editing.name}` : "New Database Connection"}
      description="Passwords and SSH passphrases are stored securely in OS Keychain."
    >
      {/* Quick URI Import */}
      <div className="mb-3 flex items-center gap-1.5 rounded border border-border bg-surface p-2">
        <Link2 className="h-3.5 w-3.5 shrink-0 text-muted" />
        <Input
          value={uriInput}
          onChange={(e) => setUriInput(e.target.value)}
          placeholder="Paste URI (postgres://, mysql://, sqlite://, redis://, mongodb://)..."
          className="h-6 border-0 bg-transparent px-1 font-mono text-[11px] focus:ring-0"
        />
        <Button variant="outline" size="xs" onClick={handleParseUri}>
          Parse URI
        </Button>
      </div>

      {/* Section Tabs */}
      <div className="mb-3 flex gap-1 border-b border-border pb-2 text-xs">
        <button
          type="button"
          onClick={() => setSection("general")}
          className={`rounded px-2.5 py-1 font-medium ${
            section === "general" ? "bg-primary text-primary-foreground" : "text-muted hover:bg-surface-muted"
          }`}
        >
          General
        </button>
        <button
          type="button"
          onClick={() => setSection("ssl")}
          className={`flex items-center gap-1 rounded px-2.5 py-1 font-medium ${
            section === "ssl" ? "bg-primary text-primary-foreground" : "text-muted hover:bg-surface-muted"
          }`}
        >
          <Shield className="h-3 w-3" /> SSL / TLS
        </button>
        <button
          type="button"
          onClick={() => setSection("ssh")}
          className={`flex items-center gap-1 rounded px-2.5 py-1 font-medium ${
            section === "ssh" ? "bg-primary text-primary-foreground" : "text-muted hover:bg-surface-muted"
          }`}
        >
          <Terminal className="h-3 w-3" /> SSH Tunnel {ssh.enabled && "(On)"}
        </button>
      </div>

      {section === "general" && (
        <div className="grid grid-cols-2 gap-3 text-xs">
          {/* U-28: Environment, Color & Read-Only at the TOP — editable even while connected */}
          <div
            className="col-span-2 grid grid-cols-12 items-center gap-2 rounded border border-border bg-surface p-2.5"
            style={form.color ? { borderLeft: `4px solid ${form.color}` } : undefined}
          >
            <label className="col-span-5 space-y-1">
              <span className="font-medium text-muted">Environment</span>
              <select
                value={form.environment}
                onChange={(e) => {
                  const env = e.target.value as EnvironmentTag;
                  const color =
                    env === "prod" ? "#ef4444" : env === "staging" ? "#f59e0b" : "#10b981";
                  setForm({ ...form, environment: env, color });
                }}
                className="h-7 w-full rounded border border-border bg-background px-2 text-xs text-foreground"
              >
                <option value="dev">Dev (Green)</option>
                <option value="staging">Staging (Amber)</option>
                <option value="prod">Production (Red + Safety Guard)</option>
              </select>
            </label>

            <label className="col-span-3 space-y-1">
              <span className="font-medium text-muted">Accent Color</span>
              <div className="flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2">
                <input
                  type="color"
                  aria-label="Connection accent color"
                  value={form.color ?? "#10b981"}
                  onChange={(e) => setForm({ ...form, color: e.target.value })}
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
                <span className="font-mono text-[10px] text-muted">
                  {form.color ?? "#10b981"}
                </span>
              </div>
            </label>

            <div className="col-span-4 flex items-center justify-between gap-2 pt-4">
              <div>
                <div className="font-medium text-foreground">Read-Only</div>
                <div className="text-[10px] text-muted">Blocks all writes</div>
              </div>
              <Switch
                checked={form.readOnly}
                onCheckedChange={(checked) => setForm({ ...form, readOnly: checked })}
              />
            </div>
          </div>

          <div className="col-span-2 grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="font-medium text-muted">Connection Name *</span>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Production Analytics DB"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-muted">Engine</span>
              <select
                value={form.engine}
                onChange={(e) => handleEngineChange(e.target.value as DatabaseEngine)}
                className="h-7 w-full rounded border border-border bg-background px-2 text-xs text-foreground"
              >
                {ENGINES.map((eng) => (
                  <option key={eng.value} value={eng.value}>
                    {eng.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {isFileBased ? (
            <label className="col-span-2 space-y-1">
              <span className="font-medium text-muted">Database File Path (or :memory:)</span>
              <div className="flex gap-1.5">
                <Input
                  value={form.filePath ?? ""}
                  onChange={(e) => setForm({ ...form, filePath: e.target.value })}
                  placeholder="/path/to/database.sqlite"
                  className="font-mono"
                />
                <Button variant="outline" onClick={handleBrowseFile}>
                  <FolderOpen className="h-3.5 w-3.5" />
                  Browse
                </Button>
              </div>
            </label>
          ) : (
            <>
              <label className="space-y-1">
                <span className="font-medium text-muted">Host</span>
                <Input
                  value={form.host ?? ""}
                  onChange={(e) => setForm({ ...form, host: e.target.value })}
                  placeholder="127.0.0.1"
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">Port</span>
                <Input
                  type="number"
                  value={form.port ?? ""}
                  onChange={(e) =>
                    setForm({ ...form, port: e.target.value ? Number(e.target.value) : null })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">Username</span>
                <Input
                  value={form.username ?? ""}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">
                  Password {form.hasPassword && "(saved in Keychain)"}
                </span>
                <Input
                  type="password"
                  value={form.password ?? ""}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  placeholder={form.hasPassword ? "•••••••• (leave empty to keep)" : ""}
                />
              </label>
              {form.engine === "redis" ? (
                <label className="space-y-1">
                  <span className="font-medium text-muted">Redis DB Index (0–15)</span>
                  <Input
                    type="number"
                    min={0}
                    max={15}
                    value={form.redisDb ?? 0}
                    onChange={(e) => setForm({ ...form, redisDb: Number(e.target.value) })}
                  />
                </label>
              ) : (
                <label className="space-y-1">
                  <span className="font-medium text-muted">Default Database</span>
                  <Input
                    value={form.database ?? ""}
                    onChange={(e) => setForm({ ...form, database: e.target.value })}
                  />
                </label>
              )}
            </>
          )}
        </div>
      )}

      {section === "ssl" && (
        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="font-medium text-muted">SSL / TLS Mode (Pure Rust rustls)</span>
            <select
              value={form.ssl.mode}
              onChange={(e) =>
                setForm({ ...form, ssl: { ...form.ssl, mode: e.target.value as SslMode } })
              }
              className="h-7 w-full rounded border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="disable">Disable</option>
              <option value="prefer">Prefer</option>
              <option value="require">Require</option>
              <option value="verifyCa">Verify CA</option>
              <option value="verifyFull">Verify Full</option>
            </select>
          </label>

          <div className="flex items-center justify-between rounded border border-border bg-surface px-3 py-2">
            <div>
              <div className="font-medium">Accept Self-Signed / Invalid Certificates</div>
              <div className="text-[11px] text-muted">
                Skip TLS certificate verification for local or staging servers.
              </div>
            </div>
            <Switch
              checked={form.ssl.acceptInvalidCerts}
              onCheckedChange={(checked) =>
                setForm({ ...form, ssl: { ...form.ssl, acceptInvalidCerts: checked } })
              }
            />
          </div>
        </div>
      )}

      {section === "ssh" && (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between rounded border border-border bg-surface px-3 py-2">
            <div>
              <div className="font-medium">Enable SSH Tunnel (Jump Host via russh)</div>
              <div className="text-[11px] text-muted">
                Forward database traffic through a bastion host over pure-Rust SSH.
              </div>
            </div>
            <Switch
              checked={ssh.enabled}
              onCheckedChange={(checked) =>
                setForm({ ...form, sshTunnel: { ...ssh, enabled: checked } })
              }
            />
          </div>

          {ssh.enabled && (
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="font-medium text-muted">SSH Host</span>
                <Input
                  value={ssh.host}
                  onChange={(e) =>
                    setForm({ ...form, sshTunnel: { ...ssh, host: e.target.value } })
                  }
                  placeholder="bastion.example.com"
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">SSH Port</span>
                <Input
                  type="number"
                  value={ssh.port}
                  onChange={(e) =>
                    setForm({ ...form, sshTunnel: { ...ssh, port: Number(e.target.value) || 22 } })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">SSH Username</span>
                <Input
                  value={ssh.username}
                  onChange={(e) =>
                    setForm({ ...form, sshTunnel: { ...ssh, username: e.target.value } })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-muted">Auth Method</span>
                <select
                  value={ssh.authMethod}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      sshTunnel: { ...ssh, authMethod: e.target.value as SshAuthMethod },
                    })
                  }
                  className="h-7 w-full rounded border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="password">Password</option>
                  <option value="privateKey">Private Key (RSA / Ed25519)</option>
                  <option value="agent">SSH Agent</option>
                </select>
              </label>

              {ssh.authMethod === "password" && (
                <label className="col-span-2 space-y-1">
                  <span className="font-medium text-muted">SSH Password</span>
                  <Input
                    type="password"
                    value={ssh.password ?? ""}
                    onChange={(e) =>
                      setForm({ ...form, sshTunnel: { ...ssh, password: e.target.value } })
                    }
                  />
                </label>
              )}

              {ssh.authMethod === "privateKey" && (
                <>
                  <label className="space-y-1">
                    <span className="font-medium text-muted">Private Key Path</span>
                    <Input
                      value={ssh.privateKeyPath ?? ""}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          sshTunnel: { ...ssh, privateKeyPath: e.target.value },
                        })
                      }
                      placeholder="~/.ssh/id_ed25519"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-medium text-muted">Key Passphrase (optional)</span>
                    <Input
                      type="password"
                      value={ssh.passphrase ?? ""}
                      onChange={(e) =>
                        setForm({ ...form, sshTunnel: { ...ssh, passphrase: e.target.value } })
                      }
                    />
                  </label>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Test / Error feedback */}
      {error && (
        <div className="mt-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}
      {testResult && (
        <div
          className={`mt-3 flex items-center gap-2 rounded border px-3 py-2 text-xs ${
            testResult.success
              ? "border-success/40 bg-success/10 text-success"
              : "border-danger/40 bg-danger/10 text-danger"
          }`}
        >
          {testResult.success ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : (
            <XCircle className="h-4 w-4 shrink-0" />
          )}
          <div className="min-w-0">
            <div className="font-medium">{testResult.message}</div>
            {testResult.serverVersion && (
              <div className="truncate text-[11px] opacity-85">
                {testResult.serverVersion} ({testResult.latencyMs}ms)
              </div>
            )}
          </div>
        </div>
      )}

      {/* Footer Actions */}
      <div className="mt-4 flex items-center justify-between border-t border-border pt-3">
        <Button variant="outline" disabled={testing} onClick={handleTest}>
          {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Test Connection
        </Button>

        <div className="flex gap-2">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={saving} onClick={handleSave}>
            {saving ? "Saving..." : "Save Connection"}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
