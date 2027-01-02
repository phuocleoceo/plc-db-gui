import { Bot, Code2, Download, FolderKanban, KeyRound, Plus, Settings2, Trash2, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select, Switch, Textarea } from "../ui/primitives";
import { api, type ConnectionConfig, type ConnectionFolder } from "../../lib/bindings";
import { errorText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useConnectionStore } from "../../stores/useConnectionStore";
import {
  useUiStore,
  type DensityMode,
  type TableClickAction,
  type ThemeMode,
  type UiLanguage,
} from "../../stores/useUiStore";

interface ExportedConnectionsBundle {
  version: 1;
  exportedAt: string;
  folders: ConnectionFolder[];
  connections: ConnectionConfig[];
}

export function SettingsModal() {
  const t = useT();
  const open = useUiStore((s) => s.settingsOpen);
  const setOpen = useUiStore((s) => s.setSettingsOpen);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);
  const language = useUiStore((s) => s.language);
  const setLanguage = useUiStore((s) => s.setLanguage);
  const editorFontSize = useUiStore((s) => s.editorFontSize);
  const setEditorFontSize = useUiStore((s) => s.setEditorFontSize);
  const editorTabSize = useUiStore((s) => s.editorTabSize);
  const setEditorTabSize = useUiStore((s) => s.setEditorTabSize);
  const editorWordWrap = useUiStore((s) => s.editorWordWrap);
  const setEditorWordWrap = useUiStore((s) => s.setEditorWordWrap);
  const editorShowLineNumbers = useUiStore((s) => s.editorShowLineNumbers);
  const setEditorShowLineNumbers = useUiStore((s) => s.setEditorShowLineNumbers);
  const defaultRowLimit = useUiStore((s) => s.defaultRowLimit);
  const setDefaultRowLimit = useUiStore((s) => s.setDefaultRowLimit);
  const defaultPageSize = useUiStore((s) => s.defaultPageSize);
  const setDefaultPageSize = useUiStore((s) => s.setDefaultPageSize);
  const queryTimeoutSeconds = useUiStore((s) => s.queryTimeoutSeconds);
  const setQueryTimeoutSeconds = useUiStore((s) => s.setQueryTimeoutSeconds);
  const tableClickAction = useUiStore((s) => s.tableClickAction);
  const setTableClickAction = useUiStore((s) => s.setTableClickAction);
  const promptSqlParameters = useUiStore((s) => s.promptSqlParameters);
  const setPromptSqlParameters = useUiStore((s) => s.setPromptSqlParameters);
  const aiConfig = useUiStore((s) => s.aiConfig);
  const setAiConfig = useUiStore((s) => s.setAiConfig);
  const customSnippets = useUiStore((s) => s.customSnippets);
  const addCustomSnippet = useUiStore((s) => s.addCustomSnippet);
  const deleteCustomSnippet = useUiStore((s) => s.deleteCustomSnippet);
  const profiles = useUiStore((s) => s.profiles);
  const addProfile = useUiStore((s) => s.addProfile);
  const deleteProfile = useUiStore((s) => s.deleteProfile);
  const pushToast = useUiStore((s) => s.pushToast);

  const connections = useConnectionStore((s) => s.connections);
  const folders = useConnectionStore((s) => s.folders);
  const saveConnection = useConnectionStore((s) => s.saveConnection);
  const saveFolder = useConnectionStore((s) => s.saveFolder);

  const [tab, setTab] = useState<"general" | "ai" | "snippets" | "profiles">("general");
  const [newProfile, setNewProfile] = useState("");
  const [snipTrigger, setSnipTrigger] = useState("");
  const [snipLabel, setSnipLabel] = useState("");
  const [snipBody, setSnipBody] = useState("");
  const [hasKeychainApiKey, setHasKeychainApiKey] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState("");

  useEffect(() => {
    if (!open || tab !== "ai") return;
    void api
      .hasAiApiKey()
      .then(setHasKeychainApiKey)
      .catch(() => setHasKeychainApiKey(false));
  }, [open, tab]);

  const handleExportConnections = async () => {
    const chosen = await api.pickSaveFile(
      "plc-db-gui-connections.json",
      "JSON",
      ["json"],
    );
    if (!chosen) return;
    try {
      const sanitizedConnections = connections.map((c) => ({
        ...c,
        password: null,
        hasPassword: false,
        sshTunnel: c.sshTunnel
          ? { ...c.sshTunnel, password: null, passphrase: null }
          : null,
      }));
      const bundle: ExportedConnectionsBundle = {
        version: 1,
        exportedAt: new Date().toISOString(),
        folders,
        connections: sanitizedConnections,
      };
      await api.writeExportFile(chosen, JSON.stringify(bundle, null, 2), false);
      pushToast({
        kind: "success",
        title: `Exported ${connections.length} connection(s)`,
        detail: "Passwords were excluded for security.",
      });
    } catch (err) {
      pushToast({ kind: "error", title: "Export failed", detail: errorText(err) });
    }
  };

  const handleImportConnections = async () => {
    const chosen = await api.pickOpenFile("JSON", ["json"]);
    if (!chosen) return;
    try {
      const text = await api.readTextFile(chosen);
      const parsed = JSON.parse(text) as Partial<ExportedConnectionsBundle>;
      const folderIdMap = new Map<string, string>();
      let importedFolders = 0;
      for (const f of parsed.folders ?? []) {
        const saved = await saveFolder({
          id: "",
          name: f.name,
          parentId: null,
          sortOrder: f.sortOrder ?? importedFolders,
        });
        folderIdMap.set(f.id, saved.id);
        importedFolders += 1;
      }
      let importedConns = 0;
      for (const c of parsed.connections ?? []) {
        await saveConnection({
          ...c,
          id: "",
          folderId: c.folderId ? (folderIdMap.get(c.folderId) ?? null) : null,
          password: null,
          hasPassword: false,
        });
        importedConns += 1;
      }
      pushToast({
        kind: "success",
        title: `Imported ${importedConns} connection(s) and ${importedFolders} folder(s)`,
      });
    } catch (err) {
      pushToast({ kind: "error", title: "Import failed", detail: errorText(err) });
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title={t("settings.title")}
      description={t("settings.description")}
      className="max-w-2xl"
    >
      <div className="space-y-4 text-xs">
        {/* Settings Tabs */}
        <div className="flex flex-wrap gap-1 border-b border-border pb-2">
          {(
            [
              { id: "general", label: t("settings.tab.general"), icon: Settings2 },
              { id: "ai", label: t("settings.tab.ai"), icon: Bot },
              { id: "snippets", label: `${t("settings.tab.snippets")} (${customSnippets.length})`, icon: Code2 },
              { id: "profiles", label: t("settings.tab.profiles"), icon: FolderKanban },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium ${
                tab === id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted hover:text-foreground"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        {tab === "general" && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted">{t("settings.theme")}</span>
                <Select
                  aria-label="Theme"
                  value={theme}
                  onValueChange={(v) => setTheme(v as ThemeMode)}
                  options={[
                    { value: "system", label: "System Default" },
                    { value: "light", label: "Light" },
                    { value: "dark", label: "Dark" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">{t("settings.density")}</span>
                <Select
                  aria-label="UI Density"
                  value={density}
                  onValueChange={(v) => setDensity(v as DensityMode)}
                  options={[
                    { value: "compact", label: "Compact" },
                    { value: "comfortable", label: "Comfortable" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">{t("settings.language")}</span>
                <Select
                  aria-label="Language"
                  value={language}
                  onValueChange={(v) => setLanguage(v as UiLanguage)}
                  options={[
                    { value: "en", label: "English" },
                    { value: "vi", label: "Tiếng Việt" },
                  ]}
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted">Editor Font Size</span>
                <Select
                  aria-label="Editor Font Size"
                  value={String(editorFontSize)}
                  onValueChange={(v) => setEditorFontSize(Number(v))}
                  options={[10, 11, 12, 13, 14, 15, 16, 18].map((n) => ({
                    value: String(n),
                    label: `${n} px`,
                  }))}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">Tab Size</span>
                <Select
                  aria-label="Editor Tab Size"
                  value={String(editorTabSize)}
                  onValueChange={(v) => setEditorTabSize(Number(v))}
                  options={[
                    { value: "2", label: "2 spaces" },
                    { value: "4", label: "4 spaces" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">Timeout Guard</span>
                <Select
                  aria-label="Query Timeout Guard"
                  value={String(queryTimeoutSeconds)}
                  onValueChange={(v) => setQueryTimeoutSeconds(Number(v))}
                  options={[
                    { value: "0", label: "No Limit" },
                    { value: "15", label: "15 seconds" },
                    { value: "30", label: "30 seconds" },
                    { value: "60", label: "60 seconds" },
                    { value: "120", label: "2 minutes" },
                    { value: "300", label: "5 minutes" },
                  ]}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted">Row Limit</span>
                <Select
                  aria-label="Default Row Limit"
                  value={String(defaultRowLimit)}
                  onValueChange={(v) => setDefaultRowLimit(Number(v))}
                  options={[200, 500, 1000, 2000, 5000].map((n) => ({
                    value: String(n),
                    label: n.toLocaleString(),
                  }))}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">Page Size</span>
                <Select
                  aria-label="Default Page Size"
                  value={String(defaultPageSize)}
                  onValueChange={(v) => setDefaultPageSize(Number(v))}
                  options={[50, 100, 250, 500].map((n) => ({
                    value: String(n),
                    label: `${n} / page`,
                  }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
                <div>
                  <div className="font-medium text-foreground">Word Wrap</div>
                  <div className="text-[11px] text-muted">Wrap long SQL lines in editor</div>
                </div>
                <Switch checked={editorWordWrap} onCheckedChange={setEditorWordWrap} />
              </div>
              <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
                <div>
                  <div className="font-medium text-foreground">Line Numbers</div>
                  <div className="text-[11px] text-muted">Show gutter line numbers</div>
                </div>
                <Switch
                  checked={editorShowLineNumbers}
                  onCheckedChange={setEditorShowLineNumbers}
                />
              </div>
            </div>

            <div className="space-y-1">
              <span className="block font-medium text-muted">
                Explorer Single-Click on Table
              </span>
              <Select
                aria-label="Explorer Single-Click on Table"
                value={tableClickAction}
                onValueChange={(v) => setTableClickAction(v as TableClickAction)}
                options={[
                  { value: "data", label: "Open Table Data (Preview Tab)" },
                  { value: "structure", label: "Open Table Structure (Skip loading rows)" },
                  { value: "select", label: "Select Only (Double-click opens Data)" },
                ]}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
              <div>
                <div className="font-medium text-foreground">Prompt for SQL Parameters</div>
                <div className="text-[11px] text-muted">
                  Show a bind-parameter dialog when running SQL containing :param, @param, or $1.
                </div>
              </div>
              <Switch
                checked={promptSqlParameters}
                onCheckedChange={setPromptSqlParameters}
              />
            </div>
          </div>
        )}

        {tab === "ai" && (
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
              <div>
                <div className="font-medium text-foreground">Enable AI SQL Assistant</div>
                <div className="text-[11px] text-muted">
                  Disabled by default. Only sends table & column names from SchemaCache — row data is
                  never sent.
                </div>
              </div>
              <Switch
                checked={aiConfig.enabled}
                onCheckedChange={(enabled) => setAiConfig({ enabled })}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted">Provider</span>
                <Select
                  value={aiConfig.provider}
                  onValueChange={(v) => {
                    const provider = v as "ollama" | "openai";
                    setAiConfig({
                      provider,
                      endpoint:
                        provider === "ollama"
                          ? "http://localhost:11434"
                          : "https://api.openai.com/v1",
                      model: provider === "ollama" ? "qwen2.5-coder:7b" : "gpt-4o-mini",
                    });
                  }}
                  options={[
                    { value: "ollama", label: "Local Ollama (Zero Cloud Egress)" },
                    { value: "openai", label: "OpenAI-Compatible API (BYOK)" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block font-medium text-muted">Model Name</span>
                <Input
                  value={aiConfig.model}
                  onChange={(e) => setAiConfig({ model: e.target.value })}
                  placeholder={aiConfig.provider === "ollama" ? "qwen2.5-coder:7b" : "gpt-4o-mini"}
                />
              </div>
            </div>

            <div className="space-y-1">
              <span className="block font-medium text-muted">Endpoint URL</span>
              <Input
                value={aiConfig.endpoint}
                onChange={(e) => setAiConfig({ endpoint: e.target.value })}
                placeholder={
                  aiConfig.provider === "ollama"
                    ? "http://localhost:11434"
                    : "https://api.openai.com/v1"
                }
              />
            </div>

            {aiConfig.provider === "openai" && (
              <div className="space-y-1.5 rounded border border-border bg-surface-muted/30 p-2.5">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    <KeyRound className="h-3.5 w-3.5 text-primary" />
                    API Key (OS Keychain)
                  </span>
                  {hasKeychainApiKey && <Badge variant="success">Saved in Keychain</Badge>}
                </div>
                <p className="text-[11px] text-muted">
                  Stored securely in OS Keychain via Rust proxy (never saved in localStorage and
                  immune to WebView CORS limits).
                </p>
                <div className="flex gap-1.5">
                  <Input
                    type="password"
                    value={apiKeyDraft}
                    onChange={(e) => setApiKeyDraft(e.target.value)}
                    placeholder={hasKeychainApiKey ? "Enter new key to replace..." : "sk-..."}
                    className="flex-1"
                  />
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={!apiKeyDraft.trim()}
                    onClick={async () => {
                      try {
                        await api.saveAiApiKey(apiKeyDraft.trim());
                        setAiConfig({ apiKey: "" });
                        setApiKeyDraft("");
                        setHasKeychainApiKey(true);
                        pushToast({ kind: "success", title: "Saved AI API key in OS Keychain" });
                      } catch (err) {
                        pushToast({
                          kind: "error",
                          title: "Failed to save AI API key",
                          detail: errorText(err),
                        });
                      }
                    }}
                  >
                    Save Key
                  </Button>
                  {hasKeychainApiKey && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={async () => {
                        await api.deleteAiApiKey().catch(() => undefined);
                        setHasKeychainApiKey(false);
                        pushToast({ kind: "info", title: "Removed AI API key from Keychain" });
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "snippets" && (
          <div className="space-y-3">
            <div className="rounded border border-border bg-surface-muted/30 p-2.5 space-y-2">
              <div className="font-medium text-foreground">Add Custom SQL Snippet</div>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  value={snipTrigger}
                  onChange={(e) => setSnipTrigger(e.target.value)}
                  placeholder="Trigger (e.g. active_users)"
                />
                <Input
                  value={snipLabel}
                  onChange={(e) => setSnipLabel(e.target.value)}
                  placeholder="Label (e.g. Active Users Last 7d)"
                />
              </div>
              <Textarea
                rows={3}
                value={snipBody}
                onChange={(e) => setSnipBody(e.target.value)}
                placeholder="SELECT * FROM users WHERE active = true LIMIT 100;"
                className="text-xs"
              />
              <div className="flex justify-end">
                <Button
                  variant="primary"
                  size="xs"
                  disabled={!snipTrigger.trim() || !snipBody.trim()}
                  onClick={() => {
                    addCustomSnippet({
                      trigger: snipTrigger.trim(),
                      label: snipLabel.trim() || snipTrigger.trim(),
                      sql: snipBody,
                    });
                    setSnipTrigger("");
                    setSnipLabel("");
                    setSnipBody("");
                    pushToast({ kind: "success", title: "Saved custom SQL snippet" });
                  }}
                >
                  <Plus className="h-3.5 w-3.5" /> Add Snippet
                </Button>
              </div>
            </div>

            <div className="max-h-48 space-y-1.5 overflow-y-auto">
              {customSnippets.length === 0 ? (
                <div className="rounded border border-dashed border-border p-3 text-center text-muted">
                  No custom snippets yet. Built-in snippets (<code>sel</code>, <code>cte</code>,{" "}
                  <code>join</code>, <code>upsert</code>, <code>win</code>) are always available.
                </div>
              ) : (
                customSnippets.map((sn) => (
                  <div
                    key={sn.id}
                    className="flex items-start justify-between gap-2 rounded border border-border bg-background p-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <Badge variant="dev">{sn.trigger}</Badge>
                        <span className="font-medium text-foreground">{sn.label}</span>
                      </div>
                      <pre className="mt-1 line-clamp-2 text-[10.5px] text-muted">
                        {sn.sql}
                      </pre>
                    </div>
                    <button
                      type="button"
                      onClick={() => deleteCustomSnippet(sn.id)}
                      className="rounded p-1 text-muted hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === "profiles" && (
          <div className="space-y-3">
            <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-3">
              <div className="font-medium text-foreground">Workspace Profiles</div>
              <p className="text-[11px] text-muted">
                Group connections into workspaces (e.g. Work, Personal, Client A). Switch profiles
                from the top bar and assign connections from the Explorer context menu.
              </p>
              <div className="flex gap-2">
                <Input
                  value={newProfile}
                  onChange={(e) => setNewProfile(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newProfile.trim()) {
                      addProfile(newProfile.trim());
                      setNewProfile("");
                    }
                  }}
                  placeholder="New profile name (e.g. Work)..."
                  className="flex-1"
                />
                <Button
                  variant="primary"
                  size="xs"
                  disabled={!newProfile.trim()}
                  onClick={() => {
                    addProfile(newProfile.trim());
                    setNewProfile("");
                  }}
                >
                  <Plus className="h-3.5 w-3.5" /> Add
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {profiles.map((p) => (
                  <span
                    key={p}
                    className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px]"
                  >
                    <span>{p}</span>
                    {p !== "Default" && (
                      <button
                        type="button"
                        onClick={() => deleteProfile(p)}
                        className="text-muted hover:text-danger"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>

            <div className="space-y-2 rounded border border-border bg-surface-muted/30 p-3">
              <div className="font-medium text-foreground">Connections Backup (JSON)</div>
              <p className="text-[11px] text-muted">
                Export or import saved connections and folders. Passwords stay in your OS Keychain
                and are never exported.
              </p>
              <div className="flex items-center gap-2 pt-1">
                <Button variant="outline" size="xs" onClick={() => void handleExportConnections()}>
                  <Download className="h-3.5 w-3.5" /> Export Connections ({connections.length})
                </Button>
                <Button variant="outline" size="xs" onClick={() => void handleImportConnections()}>
                  <Upload className="h-3.5 w-3.5" /> Import Connections...
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className="flex justify-end border-t border-border pt-3">
          <Button variant="primary" onClick={() => setOpen(false)}>
            {t("settings.done")}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
