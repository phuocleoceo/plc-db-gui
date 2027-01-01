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
  type SshConfigHost,
  type SslMode,
} from "../lib/bindings";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import { Button, Input, ModalDialog, Select, Switch } from "../components/ui/primitives";
import { withHostKeyTrust } from "../lib/sshTrust";
import { errorText } from "../lib/format";

const ENGINES: {
  value: DatabaseEngine;
  label: string;
  defaultPort: number | null;
  fileBased?: boolean;
  unavailable?: boolean;
}[] = [
  { value: "postgres", label: "PostgreSQL", defaultPort: 5432 },
  { value: "mySql", label: "MySQL / MariaDB", defaultPort: 3306 },
  { value: "sqlite", label: "SQLite", defaultPort: null, fileBased: true },
  { value: "mssql", label: "SQL Server (MSSQL)", defaultPort: 1433 },
  { value: "oracle", label: "Oracle", defaultPort: 1521 },
  { value: "redis", label: "Redis", defaultPort: 6379 },
  { value: "mongoDb", label: "MongoDB", defaultPort: 27017 },
  // Hidden by default when driver is not enabled for this build.
  { value: "duckDb", label: "DuckDB", defaultPort: null, fileBased: true, unavailable: true },
  { value: "clickHouse", label: "ClickHouse", defaultPort: 8123, unavailable: true },
];

type CertField = "caCertPath" | "clientCertPath" | "clientKeyPath";

/** Certificate files the driver of `engine` can use. */
function certFields(engine: DatabaseEngine): { key: CertField; label: string }[] {
  const ca = { key: "caCertPath", label: "CA Certificate (PEM)" } as const;
  if (engine === "mssql") return [ca];
  if (engine === "mongoDb") {
    return [ca, { key: "clientCertPath", label: "Client Certificate + Key (one PEM file)" }];
  }
  return [
    ca,
    { key: "clientCertPath", label: "Client Certificate (PEM)" },
    { key: "clientKeyPath", label: "Client Private Key (PEM)" },
  ];
}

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
    oracleUseSid: false,
    autoCommit: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function ConnectionModal() {
  const open = useUiStore((s) => s.connectionModalOpen);
  const editing = useUiStore((s) => s.editingConnection);
  const close = useUiStore((s) => s.closeConnectionModal);
  const saveConnection = useConnectionStore((s) => s.saveConnection);
  const folders = useConnectionStore((s) => s.folders);

  const [form, setForm] = useState<ConnectionConfig>(createEmptyConnection());
  const [section, setSection] = useState<"general" | "ssl" | "ssh">("general");
  const [uriInput, setUriInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([]);

  useEffect(() => {
    if (open && section === "ssh" && sshHosts.length === 0) {
      void api.listSshConfigHosts().then(setSshHosts).catch(() => setSshHosts([]));
    }
  }, [open, section, sshHosts.length]);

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
      setError(errorText(err));
    }
  };

  const handleBrowseFile = async () => {
    const selected = await openFileDialog({
      multiple: false,
      filters:
        form.engine === "duckDb"
          ? [
              {
                name: "DuckDB / Data Files",
                extensions: ["duckdb", "ddb", "db", "parquet", "csv"],
              },
            ]
          : [{ name: "Database Files", extensions: ["db", "sqlite", "sqlite3"] }],
    });
    if (typeof selected === "string") {
      setForm((prev) => ({ ...prev, filePath: selected }));
    }
  };

  const handleBrowseCert = async (key: CertField) => {
    const selected = await openFileDialog({ multiple: false });
    if (typeof selected === "string") {
      setForm((prev) => ({ ...prev, ssl: { ...prev.ssl, [key]: selected } }));
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await withHostKeyTrust(() => api.testConnection(form));
      setTestResult(res);
    } catch (err) {
      setTestResult({
        success: false,
        latencyMs: 0,
        message: errorText(err),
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
      // A schema selection belongs to one database: drop it when the target changes.
      const targetChanged =
        editing != null &&
        (["engine", "host", "port", "database", "connectionUri"] as const).some(
          (key) => (editing[key] ?? null) !== (form[key] ?? null),
        );
      await saveConnection(targetChanged ? { ...form, visibleSchemas: null } : form);
      close();
    } catch (err) {
      setError(errorText(err));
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
      <div className="mb-3 flex items-center gap-1.5 rounded border border-border bg-input p-1.5">
        <Link2 className="ml-1 h-3.5 w-3.5 shrink-0 text-muted" />
        <Input
          value={uriInput}
          onChange={(e) => setUriInput(e.target.value)}
          placeholder="Paste URI (postgres://, mysql://, sqlite://, redis://, mongodb://)..."
          className="h-6 min-w-0 flex-1 border-0 bg-transparent px-1 text-[11px] hover:border-transparent focus:ring-0"
        />
        <Button variant="outline" size="xs" className="shrink-0 whitespace-nowrap" onClick={handleParseUri}>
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
            className="col-span-2 grid grid-cols-12 items-center gap-2 rounded border border-border bg-surface-muted/40 p-2.5"
            style={form.color ? { borderLeft: `4px solid ${form.color}` } : undefined}
          >
            <div className="col-span-5 space-y-1">
              <span className="block font-medium text-muted">Environment</span>
              <Select
                aria-label="Environment"
                value={form.environment}
                onValueChange={(val) => {
                  const env = val as EnvironmentTag;
                  const color =
                    env === "prod" ? "#ef4444" : env === "staging" ? "#f59e0b" : "#10b981";
                  setForm({ ...form, environment: env, color });
                }}
                options={[
                  { value: "dev", label: "Dev (Green)" },
                  { value: "staging", label: "Staging (Amber)" },
                  { value: "prod", label: "Production (Red + Safety Guard)" },
                ]}
              />
            </div>

            <label className="col-span-3 space-y-1">
              <span className="font-medium text-muted">Accent Color</span>
              <div className="flex h-7 items-center gap-1.5 rounded border border-border bg-input px-2 transition-colors hover:border-muted/60">
                <input
                  type="color"
                  aria-label="Connection accent color"
                  value={form.color ?? "#10b981"}
                  onChange={(e) => setForm({ ...form, color: e.target.value })}
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
                <span className="text-[10px] text-muted">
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
            <div className="space-y-1">
              <span className="block font-medium text-muted">Engine</span>
              <Select
                aria-label="Engine"
                value={form.engine}
                onValueChange={(val) => handleEngineChange(val as DatabaseEngine)}
                options={ENGINES.filter((eng) => !eng.unavailable || eng.value === form.engine).map(
                  (eng) => ({ value: eng.value, label: eng.label }),
                )}
              />
            </div>
          </div>

          {folders.length > 0 && (
            <div className="col-span-2 space-y-1">
              <span className="block font-medium text-muted">Folder (Optional)</span>
              <Select
                aria-label="Folder"
                value={form.folderId ?? "__none__"}
                onValueChange={(val) =>
                  setForm({ ...form, folderId: val === "__none__" ? null : val })
                }
                options={[
                  { value: "__none__", label: "(No Folder / Root)" },
                  ...folders.map((f) => ({ value: f.id, label: f.name })),
                ]}
              />
            </div>
          )}

          {isFileBased ? (
            <label className="col-span-2 space-y-1">
              <span className="font-medium text-muted">Database File Path (or :memory:)</span>
              <div className="flex gap-1.5">
                <Input
                  value={form.filePath ?? ""}
                  onChange={(e) => setForm({ ...form, filePath: e.target.value })}
                  placeholder="/path/to/database.sqlite"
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
              ) : form.engine === "oracle" ? (
                <div className="space-y-1">
                  <span className="flex items-center justify-between font-medium text-muted">
                    {form.oracleUseSid ? "SID" : "Service Name"}
                    <span className="flex items-center gap-1.5 text-[10px] font-normal">
                      Use SID
                      <Switch
                        checked={Boolean(form.oracleUseSid)}
                        onCheckedChange={(checked) => setForm({ ...form, oracleUseSid: checked })}
                      />
                    </span>
                  </span>
                  <Input
                    value={form.database ?? ""}
                    onChange={(e) => setForm({ ...form, database: e.target.value })}
                    placeholder={form.oracleUseSid ? "ORCL" : "FREEPDB1"}
                  />
                </div>
              ) : (
                <label className="space-y-1">
                  <span className="font-medium text-muted">Default Database</span>
                  <Input
                    value={form.database ?? ""}
                    onChange={(e) => setForm({ ...form, database: e.target.value })}
                  />
                </label>
              )}
              {form.engine === "oracle" && (
                <div className="col-span-2 flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
                  <div>
                    <div className="font-medium text-foreground">Auto-commit</div>
                    <div className="text-[10px] text-muted">
                      Off (Oracle default): changes stay pending until you press Commit or
                      Rollback. On: every statement and grid save is committed immediately.
                    </div>
                  </div>
                  <Switch
                    checked={Boolean(form.autoCommit)}
                    onCheckedChange={(checked) => setForm({ ...form, autoCommit: checked })}
                  />
                </div>
              )}
            </>
          )}
        </div>
      )}

      {section === "ssl" && (
        <div className="space-y-3 text-xs">
          <div className="space-y-1">
            <span className="block font-medium text-muted">SSL / TLS Mode (Pure Rust rustls)</span>
            <Select
              aria-label="SSL / TLS Mode"
              value={form.ssl.mode}
              onValueChange={(val) =>
                setForm({ ...form, ssl: { ...form.ssl, mode: val as SslMode } })
              }
              options={[
                { value: "disable", label: "Disable" },
                { value: "prefer", label: "Prefer" },
                { value: "require", label: "Require" },
                { value: "verifyCa", label: "Verify CA" },
                { value: "verifyFull", label: "Verify Full" },
              ]}
            />
          </div>

          <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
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

          {!isFileBased &&
            form.ssl.mode !== "disable" &&
            certFields(form.engine).map(({ key, label }) => (
              <label key={key} className="block space-y-1">
                <span className="font-medium text-muted">{label}</span>
                <div className="flex gap-1.5">
                  <Input
                    value={form.ssl[key] ?? ""}
                    onChange={(e) =>
                      setForm({ ...form, ssl: { ...form.ssl, [key]: e.target.value || null } })
                    }
                    placeholder="Optional"
                  />
                  <Button variant="outline" onClick={() => void handleBrowseCert(key)}>
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse
                  </Button>
                </div>
              </label>
            ))}
        </div>
      )}

      {section === "ssh" && (
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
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
            <div className="space-y-3">
              {sshHosts.length > 0 && (
                <div className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2.5 py-1.5">
                  <span className="text-[11px] font-medium text-muted">
                    Import from ~/.ssh/config ({sshHosts.length})
                  </span>
                  <Select
                    aria-label="Import SSH host from ~/.ssh/config"
                    size="xs"
                    className="w-52"
                    value="__pick__"
                    onValueChange={(alias) => {
                      const found = sshHosts.find((h) => h.alias === alias);
                      if (!found) return;
                      setForm((prev) => ({
                        ...prev,
                        sshTunnel: {
                          ...(prev.sshTunnel ?? createEmptyConnection().sshTunnel!),
                          enabled: true,
                          host: found.hostName ?? found.alias,
                          port: found.port ?? 22,
                          username: found.user ?? prev.sshTunnel?.username ?? "",
                          authMethod: found.identityFile ? "privateKey" : "agent",
                          privateKeyPath: found.identityFile ?? null,
                        },
                      }));
                    }}
                    options={[
                      { value: "__pick__", label: "Choose host alias..." },
                      ...sshHosts.map((h) => ({
                        value: h.alias,
                        label: `${h.alias}${h.hostName && h.hostName !== h.alias ? ` (${h.hostName})` : ""}`,
                      })),
                    ]}
                  />
                </div>
              )}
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
              <div className="space-y-1">
                <span className="block font-medium text-muted">Auth Method</span>
                <Select
                  aria-label="Auth Method"
                  value={ssh.authMethod}
                  onValueChange={(val) =>
                    setForm({
                      ...form,
                      sshTunnel: { ...ssh, authMethod: val as SshAuthMethod },
                    })
                  }
                  options={[
                    { value: "password", label: "Password" },
                    { value: "privateKey", label: "Private Key (RSA / Ed25519)" },
                    { value: "agent", label: "SSH Agent" },
                  ]}
                />
              </div>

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
