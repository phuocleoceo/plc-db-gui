import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ChevronDown,
  Columns2,
  Command as CommandIcon,
  Database,
  FileCode2,
  FolderOpen,
  Moon,
  Plus,
  Rows3,
  Sun,
  Table2,
  Wrench,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { api, type ConnectionConfig } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { formatShortcut, isModKey } from "../../lib/shortcuts";
import { useChangesetStore } from "../../stores/useChangesetStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../../stores/useWorkspaceStore";
import { TableDataTab } from "../../views/TableDataTab";
import { ObjectTree } from "../ObjectTree/ObjectTree";
import { Badge, Button } from "../ui/primitives";

// U-13: Lazy-load heavy CodeMirror QueryTab and secondary views so cold start remains < 800ms
const QueryTab = lazy(() =>
  import("../../views/QueryTab").then((m) => ({ default: m.QueryTab })),
);
const StructureTab = lazy(() =>
  import("../../views/StructureTab").then((m) => ({ default: m.StructureTab })),
);
const RedisView = lazy(() =>
  import("../../views/RedisView").then((m) => ({ default: m.RedisView })),
);
const MongoView = lazy(() =>
  import("../../views/MongoView").then((m) => ({ default: m.MongoView })),
);

function renderTabBody(tab: WorkspaceTab, isDark: boolean) {
  switch (tab.kind) {
    case "table":
      return <TableDataTab tab={tab} />;
    case "query":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading SQL editor...</div>}>
          <QueryTab tab={tab} isDark={isDark} />
        </Suspense>
      );
    case "structure":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading structure...</div>}>
          <StructureTab tab={tab} />
        </Suspense>
      );
    case "redis":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading Redis view...</div>}>
          <RedisView tab={tab} />
        </Suspense>
      );
    case "mongo":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading MongoDB view...</div>}>
          <MongoView tab={tab} />
        </Suspense>
      );
  }
}

export function AppShell({ isDark }: { isDark: boolean }) {
  const tabBarRef = useRef<HTMLDivElement>(null);

  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const splitTabId = useWorkspaceStore((s) => s.splitTabId);
  const lruTabIds = useWorkspaceStore((s) => s.lruTabIds);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const reopenLastClosedTab = useWorkspaceStore((s) => s.reopenLastClosedTab);
  const pinTab = useWorkspaceStore((s) => s.pinTab);
  const toggleSplitTab = useWorkspaceStore((s) => s.toggleSplitTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);

  const connections = useConnectionStore((s) => s.connections);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const connect = useConnectionStore((s) => s.connect);
  const saveConnection = useConnectionStore((s) => s.saveConnection);

  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);

  const discardChangesetTab = useChangesetStore((s) => s.discardTab);
  const toTableChangeSet = useChangesetStore((s) => s.toTableChangeSet);

  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const requestCloseTabPrompt = useUiStore((s) => s.requestCloseTabPrompt);
  const closeTabPrompt = useUiStore((s) => s.closeTabPrompt);
  const statusMessage = useUiStore((s) => s.statusMessage);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const splitTab = splitTabId ? tabs.find((t) => t.id === splitTabId) ?? null : null;

  const activeConnColor =
    (activeTab && activeSessions[activeTab.sessionId]?.color) ??
    activeSession?.color ??
    null;

  // U-22: Safe close tab flow (Save / Discard / Cancel when dirty)
  const requestCloseTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((t) => t.id === tabId);
      if (!target) return;

      if (!target.dirty) {
        discardChangesetTab(tabId);
        closeTab(tabId);
        return;
      }

      if (target.kind === "query") {
        requestCloseTabPrompt({
          tabId: target.id,
          title: target.title,
          reason: "This SQL query tab has unsaved edits.",
          onSave: async () => {
            const now = new Date().toISOString();
            await api.saveScript({
              id: target.savedScriptId ?? "",
              name: target.title,
              folder: null,
              connectionId: target.connectionId,
              sql: target.sql ?? "",
              createdAt: now,
              updatedAt: now,
            });
            closeTab(target.id);
          },
          onDiscard: () => closeTab(target.id),
        });
        return;
      }

      if (target.kind === "table") {
        requestCloseTabPrompt({
          tabId: target.id,
          title: target.title,
          reason: "This table has uncommitted row edits in its changeset.",
          onSave: async () => {
            const cs = toTableChangeSet(target.id);
            if (cs) {
              await api.commitChangeset(target.sessionId, cs);
            }
            discardChangesetTab(target.id);
            closeTab(target.id);
          },
          onDiscard: () => {
            discardChangesetTab(target.id);
            closeTab(target.id);
          },
        });
        return;
      }

      closeTab(tabId);
    },
    [tabs, closeTab, discardChangesetTab, requestCloseTabPrompt, toTableChangeSet],
  );

  // Global IDE keyboard shortcuts: Mod+W close tab, Mod+Shift+T reopen closed tab, Mod+T new query tab
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isModKey(e)) return;
      const key = e.key.toLowerCase();
      if (key === "w" && activeTabId) {
        e.preventDefault();
        // U-22: Never confirm close if CloseTabDialog is already open
        if (!closeTabPrompt) {
          requestCloseTab(activeTabId);
        }
      } else if (key === "t" && e.shiftKey) {
        e.preventDefault();
        reopenLastClosedTab();
      } else if (key === "t" && !e.shiftKey && activeSession) {
        e.preventDefault();
        openQueryTab({
          sessionId: activeSession.sessionId,
          connectionId: activeSession.connectionId,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTabId,
    activeSession,
    closeTabPrompt,
    requestCloseTab,
    reopenLastClosedTab,
    openQueryTab,
  ]);

  // U-29: Quick connect helper for onboarding recent connections
  const handleQuickConnect = async (conn: ConnectionConfig) => {
    try {
      const existing = Object.values(activeSessions).find((s) => s.connectionId === conn.id);
      const sess = existing ?? (await connect(conn.id));
      if (!existing && conn.engine !== "redis" && conn.engine !== "mongoDb") {
        await loadSessionMetadata(sess.sessionId);
        await restoreDrafts(sess.sessionId, conn.id);
      }
      openQueryTab({ sessionId: sess.sessionId, connectionId: conn.id });
      setStatusMessage(`Connected to ${conn.name}`);
    } catch (err) {
      pushToast({ kind: "error", title: `Failed to connect to ${conn.name}`, detail: String(err) });
    }
  };

  // U-29: 1-click SQLite sample connection for first-time onboarding
  const handleCreateSampleSqlite = async () => {
    const now = new Date().toISOString();
    try {
      const saved = await saveConnection({
        id: "",
        name: "Sample SQLite (In-Memory)",
        folderId: null,
        engine: "sqlite",
        host: null,
        port: null,
        username: null,
        password: null,
        hasPassword: false,
        database: null,
        filePath: ":memory:",
        connectionUri: null,
        ssl: {
          mode: "disable",
          caCertPath: null,
          clientCertPath: null,
          clientKeyPath: null,
          acceptInvalidCerts: false,
        },
        sshTunnel: null,
        environment: "dev",
        color: "#10b981",
        readOnly: false,
        redisDb: null,
        createdAt: now,
        updatedAt: now,
      });
      const sess = await connect(saved.id);
      await loadSessionMetadata(sess.sessionId);
      openQueryTab({
        sessionId: sess.sessionId,
        connectionId: saved.id,
        title: "Sample Playground",
        sql: "CREATE TABLE demo_users (id INTEGER PRIMARY KEY, name TEXT, email TEXT);\nINSERT INTO demo_users VALUES (1, 'Alice', 'alice@example.com'), (2, 'Bob', 'bob@example.com');\nSELECT * FROM demo_users;",
      });
    } catch (err) {
      pushToast({ kind: "error", title: "Could not create SQLite sample", detail: String(err) });
    }
  };

  // U-42: Mount only active tab, split tab, and up to 5 LRU recent tabs
  const mountedTabIds = new Set<string>(lruTabIds);
  if (activeTabId) mountedTabIds.add(activeTabId);
  if (splitTabId) mountedTabIds.add(splitTabId);

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Top Desktop Toolbar */}
      <header className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-surface px-3 text-xs select-none">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1.5 font-bold tracking-tight text-foreground">
            <Database className="h-4 w-4 text-primary" />
            <span>plc-db-gui</span>
          </div>

          {activeSession && (
            <div
              className="flex items-center gap-1.5 rounded bg-surface-muted px-2 py-0.5"
              style={
                activeSession.color
                  ? { borderLeft: `3px solid ${activeSession.color}` }
                  : undefined
              }
            >
              <span className="h-2 w-2 rounded-full bg-success" />
              <span className="font-medium">{activeSession.connectionName}</span>
              <span className="text-[10px] uppercase text-muted">{activeSession.engine}</span>
              <Badge
                variant={
                  activeSession.environment === "prod"
                    ? "prod"
                    : activeSession.environment === "staging"
                      ? "staging"
                      : "dev"
                }
              >
                {activeSession.environment}
              </Badge>
              {activeSession.sshTunnelActive && <Badge variant="dev">SSH</Badge>}
              {activeSession.readOnly && <Badge variant="readonly">Read-Only</Badge>}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {activeSession && (
            <Button
              variant="outline"
              size="xs"
              onClick={() =>
                openQueryTab({
                  sessionId: activeSession.sessionId,
                  connectionId: activeSession.connectionId,
                })
              }
              title={`New SQL Query (${formatShortcut("T")})`}
            >
              <FileCode2 className="h-3.5 w-3.5 text-primary" />
              New Query
            </Button>
          )}

          <Button
            variant="outline"
            size="xs"
            onClick={() => setCommandPaletteOpen(true)}
            title={`Command Palette (${formatShortcut("K")})`}
          >
            <CommandIcon className="h-3 w-3 text-muted" />
            <span>Commands</span>
            <kbd className="ml-1 rounded bg-surface-muted px-1 text-[10px] text-muted">
              {formatShortcut("K")}
            </kbd>
          </Button>

          {/* U-40: Compact / Comfortable density switcher */}
          <Button
            variant="ghost"
            size="xs"
            aria-label={`Switch to ${density === "compact" ? "comfortable" : "compact"} density`}
            onClick={() => setDensity(density === "compact" ? "comfortable" : "compact")}
            title={`Density: ${density} (click to toggle)`}
          >
            <Rows3 className="h-3.5 w-3.5" />
          </Button>

          <Button
            variant="ghost"
            size="xs"
            aria-label="Toggle Light or Dark theme"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            title="Toggle Light / Dark theme"
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </header>

      {/* Main Workspace Area: Sidebar + Multi-Tab / Split Pane */}
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" autoSaveId="plc-db-gui-main-layout">
          <Panel defaultSize={22} minSize={15} maxSize={40}>
            <ObjectTree />
          </Panel>

          <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />

          <Panel minSize={50}>
            <div className="flex h-full flex-col">
              {/* Tab Bar with horizontal mouse-wheel scroll & overflow menu (U-41) */}
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-surface px-1 select-none">
                <div
                  ref={tabBarRef}
                  role="tablist"
                  aria-label="Open workspace tabs"
                  onWheel={(e) => {
                    if (tabBarRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                      tabBarRef.current.scrollLeft += e.deltaY;
                    }
                  }}
                  className="flex flex-1 items-center gap-0.5 overflow-x-auto"
                >
                  {tabs.map((tab) => {
                    const isActive = tab.id === activeTabId;
                    const isSplit = tab.id === splitTabId;
                    const tabColor = activeSessions[tab.sessionId]?.color;

                    return (
                      <div
                        key={tab.id}
                        role="tab"
                        aria-selected={isActive}
                        tabIndex={isActive ? 0 : -1}
                        onClick={() => setActiveTab(tab.id)}
                        onDoubleClick={() => pinTab(tab.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setActiveTab(tab.id);
                          }
                        }}
                        style={
                          tabColor
                            ? { borderTop: `2px solid ${tabColor}` }
                            : undefined
                        }
                        className={cn(
                          "group flex h-7 max-w-52 shrink-0 cursor-pointer items-center gap-1.5 rounded-t border-x border-t px-2.5 text-xs focus-visible:ring-2 focus-visible:ring-primary/50",
                          isActive
                            ? "border-border bg-background font-medium text-foreground"
                            : "border-transparent text-muted hover:bg-surface-muted/70 hover:text-foreground",
                        )}
                      >
                        {tab.kind === "table" && <Table2 className="h-3 w-3 shrink-0 text-primary" />}
                        {tab.kind === "query" && <FileCode2 className="h-3 w-3 shrink-0 text-emerald-500" />}
                        {tab.kind === "structure" && <Wrench className="h-3 w-3 shrink-0 text-amber-500" />}
                        {(tab.kind === "redis" || tab.kind === "mongo") && (
                          <Database className="h-3 w-3 shrink-0 text-sky-500" />
                        )}
                        <span className={cn("truncate", tab.isPreview && "italic")}>
                          {tab.title}
                        </span>
                        {tab.dirty && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                            title="Unsaved changes"
                            aria-label="Unsaved changes"
                          />
                        )}
                        {isSplit && <Badge variant="dev">Split</Badge>}
                        <button
                          type="button"
                          aria-label={`Close ${tab.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            requestCloseTab(tab.id);
                          }}
                          className="ml-0.5 rounded p-0.5 opacity-60 hover:bg-surface-muted hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="flex shrink-0 items-center gap-0.5 pl-1">
                  {/* U-41: Tab overflow list menu */}
                  {tabs.length > 1 && (
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label="List all open tabs"
                          title="All open tabs"
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                        </Button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content className="z-50 max-h-72 min-w-52 overflow-y-auto rounded-md border border-border bg-background p-1 text-xs shadow-lg">
                          {tabs.map((t) => (
                            <DropdownMenu.Item
                              key={t.id}
                              onSelect={() => setActiveTab(t.id)}
                              className={cn(
                                "flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none",
                                t.id === activeTabId && "bg-primary/10 font-semibold text-primary",
                              )}
                            >
                              <span className={cn("truncate", t.isPreview && "italic")}>
                                {t.title}
                              </span>
                              {t.dirty && <span className="h-1.5 w-1.5 rounded-full bg-warning" />}
                            </DropdownMenu.Item>
                          ))}
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  )}

                  {tabs.length >= 2 && activeTab && (
                    <Button
                      variant={splitTab ? "primary" : "ghost"}
                      size="xs"
                      aria-label="Toggle split pane"
                      onClick={() => {
                        if (splitTab) {
                          toggleSplitTab(null);
                        } else {
                          const other = tabs.find((t) => t.id !== activeTab.id);
                          if (other) toggleSplitTab(other.id);
                        }
                      }}
                      title="Toggle Split Pane"
                    >
                      <Columns2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {/* Active Tab(s) Content with LRU keep-alive (U-42) & Onboarding Empty State (U-29) */}
              <div className="relative min-h-0 flex-1">
                {!activeTab ? (
                  <div className="flex h-full flex-col items-center justify-center gap-6 overflow-y-auto p-6 text-center">
                    <div className="space-y-1.5">
                      <Database className="mx-auto h-10 w-10 text-primary/70" />
                      <h2 className="text-base font-semibold text-foreground">
                        Welcome to plc-db-gui
                      </h2>
                      <p className="text-xs text-muted">
                        Fast, native multi-engine database client built with Rust + Tauri v2.
                      </p>
                    </div>

                    {/* Quick Actions */}
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button variant="primary" onClick={() => openConnectionModal(null)}>
                        <Plus className="h-3.5 w-3.5" /> New Connection
                      </Button>
                      {connections.length === 0 && (
                        <Button variant="outline" onClick={() => void handleCreateSampleSqlite()}>
                          <Database className="h-3.5 w-3.5 text-success" /> Try SQLite Sample
                        </Button>
                      )}
                      {activeSession && (
                        <>
                          <Button
                            variant="outline"
                            onClick={() =>
                              openQueryTab({
                                sessionId: activeSession.sessionId,
                                connectionId: activeSession.connectionId,
                              })
                            }
                          >
                            <FileCode2 className="h-3.5 w-3.5 text-primary" /> New SQL Query
                          </Button>
                          <Button
                            variant="outline"
                            onClick={() =>
                              openImportExportModal({
                                mode: "sqlFile",
                                sessionId: activeSession.sessionId,
                              })
                            }
                          >
                            <FolderOpen className="h-3.5 w-3.5" /> Open SQL File
                          </Button>
                        </>
                      )}
                    </div>

                    {/* Recent Connections */}
                    {connections.length > 0 && (
                      <div className="w-full max-w-md space-y-2 text-left">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                          Recent Connections
                        </div>
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {connections.slice(0, 6).map((conn) => (
                            <button
                              key={conn.id}
                              type="button"
                              onClick={() => void handleQuickConnect(conn)}
                              style={
                                conn.color
                                  ? { borderLeft: `3px solid ${conn.color}` }
                                  : undefined
                              }
                              className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2.5 py-2 text-left text-xs hover:border-primary hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-primary/50"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium text-foreground">
                                  {conn.name}
                                </div>
                                <div className="truncate text-[10px] uppercase text-muted">
                                  {conn.engine} {conn.database ? `· ${conn.database}` : ""}
                                </div>
                              </div>
                              <Badge
                                variant={
                                  conn.environment === "prod"
                                    ? "prod"
                                    : conn.environment === "staging"
                                      ? "staging"
                                      : "dev"
                                }
                              >
                                {conn.environment}
                              </Badge>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Essential Shortcuts Cheat Sheet (U-29) */}
                    <div className="w-full max-w-md rounded-md border border-border bg-surface p-3 text-left text-xs">
                      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                        Essential Shortcuts
                      </div>
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                        {[
                          ["Run statement / selection", formatShortcut("Enter")],
                          ["Run full script", `Shift+${formatShortcut("Enter")}`],
                          ["Command palette", formatShortcut("K")],
                          ["New query tab", formatShortcut("T")],
                          ["Close tab", formatShortcut("W")],
                          ["Reopen closed tab", `Shift+${formatShortcut("T")}`],
                          ["Save changes / script", formatShortcut("S")],
                          ["Cancel running query", "Esc"],
                        ].map(([label, keys]) => (
                          <div key={label} className="flex items-center justify-between gap-2">
                            <span className="text-muted">{label}</span>
                            <kbd className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                              {keys}
                            </kbd>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : splitTab && splitTab.id !== activeTab.id ? (
                  <PanelGroup direction="horizontal">
                    <Panel minSize={30}>{renderTabBody(activeTab, isDark)}</Panel>
                    <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />
                    <Panel minSize={30}>{renderTabBody(splitTab, isDark)}</Panel>
                  </PanelGroup>
                ) : (
                  // U-42: Keep up to 5 LRU tabs mounted so switching preserves state/results
                  tabs
                    .filter((t) => mountedTabIds.has(t.id))
                    .map((t) => (
                      <div
                        key={t.id}
                        className={cn(
                          "h-full w-full",
                          t.id !== activeTab.id && "hidden",
                        )}
                      >
                        {renderTabBody(t, isDark)}
                      </div>
                    ))
                )}
              </div>
            </div>
          </Panel>
        </PanelGroup>
      </div>

      {/* Bottom Status Bar with Environment Color Accent (U-28) */}
      <footer
        style={activeConnColor ? { borderTop: `2px solid ${activeConnColor}` } : undefined}
        className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-surface px-3 text-[11px] text-muted select-none"
      >
        <div className="truncate">{statusMessage}</div>
        <div className="flex items-center gap-3">
          {activeSession?.serverVersion && (
            <span className="max-w-72 truncate">{activeSession.serverVersion}</span>
          )}
          <span className="capitalize">{density}</span>
          <span>{tabs.length} open tab(s)</span>
        </div>
      </footer>
    </div>
  );
}
