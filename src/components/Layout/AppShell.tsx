import {
  Command as CommandIcon,
  Database,
  FileCode2,
  FolderKanban,
  FolderOpen,
  Loader2,
  Lock,
  Moon,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Rows3,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  WifiOff,
} from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { api, type ConnectionConfig } from "../../lib/bindings";
import { cn } from "../../lib/cn";
import { useT } from "../../lib/i18n";
import { formatShortcut, modKeyLabel } from "../../lib/shortcuts";
import { useAuditStore } from "../../stores/useAuditStore";
import { useChangesetStore } from "../../stores/useChangesetStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useDiagramStore } from "../../stores/useDiagramStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useTransactionStore } from "../../stores/useTransactionStore";
import { useUiStore } from "../../stores/useUiStore";
import {
  getTabSql,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../../stores/useWorkspaceStore";
import { ObjectTree } from "../ObjectTree/ObjectTree";
import { Badge, Button, Select } from "../ui/primitives";
import { StatusBar } from "./StatusBar";
import { TabBar } from "./TabBar";
import { errorText } from "../../lib/format";

// U-13: Lazy-load heavy views so cold start remains < 800ms & main bundle stays lean
const TableDataTab = lazy(() =>
  import("../../views/TableDataTab").then((m) => ({ default: m.TableDataTab })),
);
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
const DiagramTab = lazy(() =>
  import("../../views/DiagramTab").then((m) => ({ default: m.DiagramTab })),
);
const ServerMonitorTab = lazy(() =>
  import("../../views/ServerMonitorTab").then((m) => ({ default: m.ServerMonitorTab })),
);
const QueryBuilderTab = lazy(() =>
  import("../../views/QueryBuilderTab").then((m) => ({ default: m.QueryBuilderTab })),
);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], .cm-editor'));
}

function renderTabBody(tab: WorkspaceTab, isDark: boolean, isActive: boolean) {
  switch (tab.kind) {
    case "table":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading table grid...</div>}>
          <TableDataTab tab={tab} isDark={isDark} />
        </Suspense>
      );
    case "query":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading SQL editor...</div>}>
          <QueryTab tab={tab} isDark={isDark} isActive={isActive} />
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
          <RedisView tab={tab} isDark={isDark} />
        </Suspense>
      );
    case "mongo":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading MongoDB view...</div>}>
          {/* Keyed: split panes swap tabs in place, and a filter belongs to one collection. */}
          <MongoView key={tab.id} tab={tab} isDark={isDark} />
        </Suspense>
      );
    case "diagram":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading ER diagram...</div>}>
          <DiagramTab key={tab.id} tab={tab} isDark={isDark} />
        </Suspense>
      );
    case "monitor":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading server monitor...</div>}>
          <ServerMonitorTab key={tab.id} tab={tab} isActive={isActive} />
        </Suspense>
      );
    case "builder":
      return (
        <Suspense fallback={<div className="p-4 text-xs text-muted">Loading query builder...</div>}>
          <QueryBuilderTab key={tab.id} tab={tab} />
        </Suspense>
      );
  }
}

/**
 * Selects its own tab from the store so a change to one tab (dirty flag, title, ...)
 * only re-renders that tab's body, not every mounted tab.
 */
const TabBody = memo(function TabBody({
  tabId,
  isDark,
  isActive,
}: {
  tabId: string;
  isDark: boolean;
  isActive: boolean;
}) {
  const tab = useWorkspaceStore((s) => s.tabs.find((t) => t.id === tabId));
  if (!tab) return null;
  return renderTabBody(tab, isDark, isActive);
});

export function AppShell({ isDark }: { isDark: boolean }) {
  const [lockingProd, setLockingProd] = useState(false);

  // Subscribe to tab IDs only (shallow) so tab content/flag changes don't re-render the shell
  const tabIds = useWorkspaceStore(useShallow((s) => s.tabs.map((t) => t.id)));
  const activeTabSessionId = useWorkspaceStore(
    (s) => s.tabs.find((t) => t.id === s.activeTabId)?.sessionId ?? null,
  );
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const splitTabId = useWorkspaceStore((s) => s.splitTabId);
  const lruTabIds = useWorkspaceStore((s) => s.lruTabIds);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const reopenLastClosedTab = useWorkspaceStore((s) => s.reopenLastClosedTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);

  const connections = useConnectionStore((s) => s.connections);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const staleSessionIds = useConnectionStore((s) => s.staleSessionIds);
  const reconnectingIds = useConnectionStore((s) => s.reconnectingIds);
  const connect = useConnectionStore((s) => s.connect);
  const pingSession = useConnectionStore((s) => s.pingSession);
  const reconnectSession = useConnectionStore((s) => s.reconnectSession);
  const selectSession = useConnectionStore((s) => s.selectSession);
  const saveConnection = useConnectionStore((s) => s.saveConnection);
  const lastHealthPingRef = useRef<number>(0);

  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);

  const discardChangesetTab = useChangesetStore((s) => s.discardTab);
  const toTableChangeSet = useChangesetStore((s) => s.toTableChangeSet);
  const discardDiagramTab = useDiagramStore((s) => s.discardTab);

  const t = useT();
  const setTheme = useUiStore((s) => s.setTheme);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const setGlobalSearchOpen = useUiStore((s) => s.setGlobalSearchOpen);
  const setAuditLogOpen = useUiStore((s) => s.setAuditLogOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const profiles = useUiStore((s) => s.profiles);
  const activeProfile = useUiStore((s) => s.activeProfile);
  const setActiveProfile = useUiStore((s) => s.setActiveProfile);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const requestCloseTabPrompt = useUiStore((s) => s.requestCloseTabPrompt);
  const closeTabPrompt = useUiStore((s) => s.closeTabPrompt);
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const hasActiveTab = activeTabId !== null && tabIds.includes(activeTabId);
  const hasSplitTab = splitTabId !== null && tabIds.includes(splitTabId);

  const effectiveSession =
    (activeTabSessionId !== null ? activeSessions[activeTabSessionId] : undefined) ??
    activeSession;

  const activeConnColor = effectiveSession?.color ?? null;
  const isEffectiveStale = Boolean(
    effectiveSession && staleSessionIds[effectiveSession.sessionId],
  );
  const isEffectiveReconnecting = Boolean(
    effectiveSession && reconnectingIds[effectiveSession.sessionId],
  );

  // Silent healthcheck on window focus / network online (throttled to 30s) to catch dropped idle sessions
  useEffect(() => {
    const checkActiveHealth = () => {
      const sid = effectiveSession?.sessionId;
      if (!sid || effectiveSession.engine === "sqlite") return;
      const now = Date.now();
      if (now - lastHealthPingRef.current < 30_000) return;
      lastHealthPingRef.current = now;
      void pingSession(sid);
    };
    window.addEventListener("focus", checkActiveHealth);
    window.addEventListener("online", checkActiveHealth);
    return () => {
      window.removeEventListener("focus", checkActiveHealth);
      window.removeEventListener("online", checkActiveHealth);
    };
  }, [effectiveSession?.sessionId, effectiveSession?.engine, pingSession]);

  const handleReconnectEffective = async () => {
    if (!effectiveSession || isEffectiveReconnecting) return;
    try {
      await reconnectSession(effectiveSession.sessionId);
      pushToast({
        kind: "success",
        title: `Reconnected to ${effectiveSession.connectionName}`,
      });
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Reconnect failed: ${effectiveSession.connectionName}`,
        detail: errorText(err),
      });
    }
  };

  // U-22: Safe close tab flow (Save / Discard / Cancel when dirty)
  const requestCloseTab = useCallback(
    (tabId: string) => {
      const target = useWorkspaceStore.getState().tabs.find((t) => t.id === tabId);
      if (!target) return;

      if (!target.dirty) {
        discardChangesetTab(tabId);
        discardDiagramTab(tabId);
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
              sql: getTabSql(target.id),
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
            if (!cs) {
              discardChangesetTab(target.id);
              closeTab(target.id);
              return;
            }
            const sess = useConnectionStore.getState().activeSessions[target.sessionId];
            const commitNow = async (confirmedProd: boolean) => {
              const res = await api.commitChangeset(target.sessionId, cs, confirmedProd);
              useAuditStore.getState().record({
                connectionName: sess?.connectionName ?? target.connectionId,
                environment: sess?.environment ?? "dev",
                action: "CHANGESET",
                summary: `Saved ${res.statementsExecuted} statement(s) on ${target.table ?? target.title} (${res.totalRowsAffected} row(s))`,
                sqlPreview: `${cs.inserts.length} insert(s), ${cs.updates.length} update(s), ${cs.deletes.length} delete(s)`,
                status: "success",
              });
              await useTransactionStore.getState().refresh(target.sessionId);
              discardChangesetTab(target.id);
              closeTab(target.id);
            };
            if (sess?.environment === "prod") {
              await new Promise<void>((resolve, reject) => {
                useUiStore.getState().requestDangerConfirm({
                  title: `Commit changes to Production table "${target.table ?? target.title}"?`,
                  environment: "prod",
                  requireTypeObject: target.table ?? target.title,
                  warnings: [
                    {
                      kind: "CHANGESET",
                      line: 1,
                      reason: `Closing tab will commit ${cs.inserts.length} insert(s), ${cs.updates.length} update(s), and ${cs.deletes.length} delete(s) on Production.`,
                      statementPreview: `Changeset on ${target.table ?? target.title}`,
                      targetObject: target.table ?? target.title,
                    },
                  ],
                  onConfirm: () => {
                    void commitNow(true).then(resolve, reject);
                  },
                });
              });
              return;
            }
            await commitNow(false);
          },
          onDiscard: () => {
            discardChangesetTab(target.id);
            closeTab(target.id);
          },
        });
        return;
      }

      discardDiagramTab(tabId);
      closeTab(tabId);
    },
    [closeTab, discardChangesetTab, discardDiagramTab, requestCloseTabPrompt, toTableChangeSet],
  );

  // Global IDE keyboard shortcuts & UI Zoom (keyboard + Cmd/Ctrl wheel)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const hasMod = e.metaKey || e.ctrlKey;

      // `?` opens Keyboard Shortcuts when not typing in an editable field
      if (!hasMod && !e.altKey && e.key === "?" && !isEditableTarget(e.target)) {
        e.preventDefault();
        const ui = useUiStore.getState();
        ui.setShortcutsOpen(!ui.shortcutsOpen);
        return;
      }

      if (!hasMod || e.altKey) return;

      // UI Zoom: Cmd/Ctrl + =/+, -, 0
      if (e.key === "=" || e.key === "+" || e.code === "NumpadAdd") {
        e.preventDefault();
        useUiStore.getState().zoomIn();
        return;
      }
      if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
        e.preventDefault();
        useUiStore.getState().zoomOut();
        return;
      }
      if (!e.shiftKey && (e.key === "0" || e.code === "Numpad0")) {
        e.preventDefault();
        useUiStore.getState().resetZoom();
        return;
      }

      // Tab switching: Cmd/Ctrl + 1..9 (9 = last tab)
      if (!e.shiftKey && e.key >= "1" && e.key <= "9") {
        const currentTabs = useWorkspaceStore.getState().tabs;
        if (currentTabs.length === 0) return;
        e.preventDefault();
        const digit = Number(e.key);
        const target =
          digit === 9 ? currentTabs[currentTabs.length - 1] : currentTabs[digit - 1];
        if (target) {
          useWorkspaceStore.getState().setActiveTab(target.id);
        }
        return;
      }

      const key = e.key.toLowerCase();
      if (key === "f" && e.shiftKey) {
        e.preventDefault();
        useUiStore.getState().setGlobalSearchOpen(true);
      } else if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        useUiStore.getState().toggleSidebar();
      } else if (key === "w" && activeTabId) {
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

    let lastWheelZoomAt = 0;
    const onWheel = (e: WheelEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      const now = Date.now();
      if (now - lastWheelZoomAt < 80 || Math.abs(e.deltaY) < 2) return;
      lastWheelZoomAt = now;
      if (e.deltaY < 0) {
        useUiStore.getState().zoomIn();
      } else if (e.deltaY > 0) {
        useUiStore.getState().zoomOut();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("wheel", onWheel);
    };
  }, [
    activeTabId,
    activeSession,
    closeTabPrompt,
    requestCloseTab,
    reopenLastClosedTab,
    openQueryTab,
  ]);

  // 1-click Read-Only lock for writable Production connections
  const handleEnableProdReadOnly = async () => {
    if (!effectiveSession || lockingProd) return;
    const conn = connections.find((c) => c.id === effectiveSession.connectionId);
    if (!conn) return;
    setLockingProd(true);
    try {
      await saveConnection({ ...conn, readOnly: true });
      pushToast({
        kind: "success",
        title: "Read-Only guard enabled",
        detail: `${conn.name} is now locked to read-only mode.`,
      });
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Failed to enable Read-Only mode",
        detail: errorText(err),
      });
    } finally {
      setLockingProd(false);
    }
  };

  // U-29: Quick connect helper for onboarding recent connections & collapsed rail
  const handleQuickConnect = async (conn: ConnectionConfig) => {
    try {
      const existing = Object.values(activeSessions).find((s) => s.connectionId === conn.id);
      if (existing) {
        selectSession(existing.sessionId);
        setStatusMessage(`Selected ${conn.name}`);
        return;
      }
      const sess = await connect(conn.id);
      if (conn.engine !== "redis" && conn.engine !== "mongoDb") {
        await loadSessionMetadata(sess.sessionId);
        await restoreDrafts(sess.sessionId, conn.id);
      }
      openQueryTab({ sessionId: sess.sessionId, connectionId: conn.id });
      setStatusMessage(`Connected to ${conn.name}`);
    } catch (err) {
      pushToast({ kind: "error", title: `Failed to connect to ${conn.name}`, detail: errorText(err) });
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
      pushToast({ kind: "error", title: "Could not create SQLite sample", detail: errorText(err) });
    }
  };

  // U-42: Mount only active tab, split tab, and up to 5 LRU recent tabs
  const mountedTabIds = new Set<string>(lruTabIds);
  if (activeTabId) mountedTabIds.add(activeTabId);
  if (splitTabId) mountedTabIds.add(splitTabId);

  const mainWorkspace = (
    <div className="flex h-full flex-col">
      <TabBar onRequestCloseTab={requestCloseTab} />

      {/* Stale / Dropped Connection Auto-Reconnect Banner */}
      {effectiveSession && isEffectiveStale && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/12 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200 select-none">
          <div className="flex items-center gap-2">
            <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>{effectiveSession.connectionName}</strong> — {t("session.staleBanner")}
            </span>
          </div>
          <button
            type="button"
            disabled={isEffectiveReconnecting}
            onClick={() => void handleReconnectEffective()}
            className="inline-flex items-center gap-1 rounded border border-amber-500/50 bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {isEffectiveReconnecting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            {isEffectiveReconnecting ? t("session.reconnecting") : t("session.reconnect")}
          </button>
        </div>
      )}

      {/* Production Writable Safety Banner */}
      {effectiveSession && effectiveSession.environment === "prod" && !effectiveSession.readOnly && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-red-500/40 bg-red-500/12 px-3 py-1.5 text-[11px] text-red-700 dark:text-red-200 select-none">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-red-500 dark:text-red-400" />
            <span>
              <strong className="text-red-800 dark:text-red-300">
                Production connection &ldquo;{effectiveSession.connectionName}&rdquo; is writable
              </strong>{" "}
              — queries and inline edits affect live production data.
            </span>
          </div>
          <button
            type="button"
            disabled={lockingProd}
            onClick={() => void handleEnableProdReadOnly()}
            className="inline-flex items-center gap-1 rounded border border-red-400/50 bg-red-600/85 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-red-600 disabled:opacity-50"
          >
            <Lock className="h-3 w-3" /> Enable Read-Only
          </button>
        </div>
      )}

      {/* Active Tab(s) Content with LRU keep-alive (U-42) & Onboarding Empty State (U-29) */}
      <div className="relative min-h-0 flex-1">
        {!hasActiveTab || !activeTabId ? (
          <div className="flex h-full flex-col items-center justify-center gap-6 overflow-y-auto p-6 text-center">
            <div className="space-y-1.5">
              <div className="mx-auto mb-2 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <Database className="h-8 w-8" />
              </div>
              <h2 className="text-base font-semibold text-foreground">{t("app.welcomeTitle")}</h2>
              <p className="text-xs text-muted">{t("app.welcomeSubtitle")}</p>
            </div>

            {/* Quick Actions */}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => openConnectionModal(null)}>
                <Plus className="h-3.5 w-3.5" /> {t("app.newConnection")}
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
                      style={conn.color ? { borderLeft: `3px solid ${conn.color}` } : undefined}
                      className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2.5 py-2 text-left text-xs hover:border-primary hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-primary/50"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{conn.name}</div>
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
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                  Essential Shortcuts
                </span>
                <button
                  type="button"
                  onClick={() => useUiStore.getState().setShortcutsOpen(true)}
                  className="text-[11px] text-primary hover:underline"
                >
                  View all (?)
                </button>
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                {[
                  ["Run statement / selection", formatShortcut("Enter")],
                  ["Run full script", `Shift+${formatShortcut("Enter")}`],
                  ["Command palette", formatShortcut("K")],
                  ["Toggle sidebar", formatShortcut("B")],
                  ["New query tab", formatShortcut("T")],
                  ["Close / Reopen tab", `${formatShortcut("W")} / ⇧${formatShortcut("T")}`],
                  ["Zoom In / Out / Reset", `${modKeyLabel}+/- / 0`],
                  ["Switch tab 1–9", `${modKeyLabel}+1–9`],
                ].map(([label, keys]) => (
                  <div key={label} className="flex items-center justify-between gap-2">
                    <span className="text-muted">{label}</span>
                    <kbd className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-foreground">
                      {keys}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          // P1-08: Keep a single flat DOM parent across normal & split-pane modes so
          // toggling split pane never unmounts/remounts open tabs (preserving state & results).
          <div className="flex h-full w-full min-w-0">
            {tabIds
              .filter((id) => mountedTabIds.has(id) || id === activeTabId || id === splitTabId)
              .map((id) => {
                const isSplitActive = Boolean(hasSplitTab && splitTabId && splitTabId !== activeTabId);
                const isPrimary = id === activeTabId;
                const isSecondary = isSplitActive && id === splitTabId;
                const visible = isPrimary || isSecondary;
                return (
                  <div
                    key={id}
                    style={
                      isSplitActive && visible
                        ? { order: isPrimary ? 0 : 1 }
                        : undefined
                    }
                    className={cn(
                      "h-full min-w-0 flex-1",
                      !visible && "hidden",
                      isSecondary && "border-l border-border",
                    )}
                  >
                    <TabBody tabId={id} isDark={isDark} isActive={visible} />
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Top Desktop Toolbar */}
      <header className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-surface px-3 text-xs select-none">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1.5 font-bold tracking-tight text-foreground">
            <Database className="h-4 w-4 text-primary" />
            <span>DB Gui</span>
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
          {profiles.length >= 1 && (
            <div className="flex items-center gap-1" title="Workspace Profile">
              <FolderKanban className="h-3.5 w-3.5 text-muted" />
              <Select
                aria-label="Workspace Profile"
                size="xs"
                className="w-28"
                value={activeProfile ?? "All"}
                onValueChange={(v) => setActiveProfile(v === "All" ? null : v)}
                options={[
                  { value: "All", label: "All Profiles" },
                  ...profiles.map((p) => ({ value: p, label: p })),
                ]}
              />
            </div>
          )}

          {activeSession && (
            <>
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
                {t("app.newQuery")}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setGlobalSearchOpen(true)}
                title={`Global Schema & Data Search (Shift+${formatShortcut("F")})`}
              >
                <Search className="h-3.5 w-3.5" />
                {t("app.search")}
              </Button>
            </>
          )}

          <Button
            variant="outline"
            size="xs"
            onClick={() => setCommandPaletteOpen(true)}
            title={`Command Palette (${formatShortcut("K")})`}
          >
            <CommandIcon className="h-3 w-3 text-muted" />
            <span>{t("app.commands")}</span>
            <kbd className="ml-1 rounded bg-surface-muted px-1 text-[10px] text-muted">
              {formatShortcut("K")}
            </kbd>
          </Button>

          <Button
            variant="ghost"
            size="xs"
            aria-label="Open Audit Log"
            onClick={() => setAuditLogOpen(true)}
            title={t("app.auditLog")}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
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
            aria-label="Open Settings"
            onClick={() => setSettingsOpen(true)}
            title={t("app.settings")}
          >
            <Settings className="h-3.5 w-3.5" />
          </Button>

          <Button
            variant="ghost"
            size="xs"
            aria-label="Toggle Light or Dark theme"
            onClick={() => setTheme(isDark ? "light" : "dark")}
            title={isDark ? "Switch to Light Theme" : "Switch to Dark Theme"}
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </header>

      {/* Main Workspace Area: Collapsible Sidebar + Multi-Tab / Split Pane */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {sidebarCollapsed ? (
          <div className="flex h-full w-full overflow-hidden">
            {/* Collapsed Explorer Icon Rail */}
            <aside className="flex h-full w-11 shrink-0 flex-col items-center border-r border-border bg-surface py-2 select-none">
              <button
                type="button"
                onClick={toggleSidebar}
                title={`Expand Sidebar (${formatShortcut("B")})`}
                aria-label="Expand Sidebar"
                className="rounded p-1.5 text-muted hover:bg-surface-muted hover:text-foreground"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => openConnectionModal(null)}
                title="New Connection"
                aria-label="New Connection"
                className="mt-2 rounded bg-primary/15 p-1.5 text-primary hover:bg-primary/25"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>

              <div className="my-2 w-6 border-t border-border" />

              <div className="flex flex-1 flex-col items-center gap-1.5 overflow-y-auto py-0.5">
                {connections.map((conn) => {
                  const isConnected = Object.values(activeSessions).some(
                    (s) => s.connectionId === conn.id,
                  );
                  const isSelected = activeSession?.connectionId === conn.id;
                  const envDot =
                    conn.environment === "prod"
                      ? "bg-red-500"
                      : conn.environment === "staging"
                        ? "bg-amber-500"
                        : "bg-emerald-500";
                  return (
                    <button
                      key={conn.id}
                      type="button"
                      title={`${conn.name} (${conn.engine.toUpperCase()} · ${conn.environment.toUpperCase()})${isConnected ? " — Connected" : ""}`}
                      onClick={() => void handleQuickConnect(conn)}
                      className={cn(
                        "relative flex h-8 w-8 items-center justify-center rounded-md border text-[11px] font-semibold uppercase transition-colors",
                        isSelected
                          ? "border-primary/50 bg-primary/15 text-primary"
                          : "border-transparent text-muted hover:bg-surface-muted hover:text-foreground",
                      )}
                    >
                      {conn.name.slice(0, 2)}
                      <span
                        className={cn(
                          "absolute bottom-0.5 right-0.5 h-1.5 w-1.5 rounded-full",
                          envDot,
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            </aside>

            <div className="min-w-0 flex-1">{mainWorkspace}</div>
          </div>
        ) : (
          <PanelGroup direction="horizontal" autoSaveId="plc-db-gui-main-layout">
            <Panel defaultSize={22} minSize={15} maxSize={40}>
              <ObjectTree />
            </Panel>

            <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60 transition-colors" />

            <Panel minSize={50}>{mainWorkspace}</Panel>
          </PanelGroup>
        )}
      </div>

      {/* Bottom Status Bar with Zoom, Sidebar Toggle, Theme, Shortcuts & Env Accent */}
      <StatusBar
        isDark={isDark}
        activeSession={effectiveSession}
        activeConnColor={activeConnColor}
        openTabCount={tabIds.length}
      />
    </div>
  );
}
