import {
  Columns2,
  Command as CommandIcon,
  Database,
  FileCode2,
  Moon,
  Plus,
  Sun,
  Table2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { cn } from "../../lib/cn";
import { formatShortcut, isModKey } from "../../lib/shortcuts";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore, type WorkspaceTab } from "../../stores/useWorkspaceStore";
import { MongoView } from "../../views/MongoView";
import { QueryTab } from "../../views/QueryTab";
import { RedisView } from "../../views/RedisView";
import { StructureTab } from "../../views/StructureTab";
import { TableDataTab } from "../../views/TableDataTab";
import { ObjectTree } from "../ObjectTree/ObjectTree";
import { Badge, Button } from "../ui/primitives";

function renderTabBody(tab: WorkspaceTab, isDark: boolean) {
  switch (tab.kind) {
    case "table":
      return <TableDataTab key={tab.id} tab={tab} />;
    case "query":
      return <QueryTab key={tab.id} tab={tab} isDark={isDark} />;
    case "structure":
      return <StructureTab key={tab.id} tab={tab} />;
    case "redis":
      return <RedisView key={tab.id} tab={tab} />;
    case "mongo":
      return <MongoView key={tab.id} tab={tab} />;
  }
}

export function AppShell({ isDark }: { isDark: boolean }) {
  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const splitTabId = useWorkspaceStore((s) => s.splitTabId);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const toggleSplitTab = useWorkspaceStore((s) => s.toggleSplitTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);

  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const activeSessions = useConnectionStore((s) => s.activeSessions);

  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const statusMessage = useUiStore((s) => s.statusMessage);

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const splitTab = splitTabId ? tabs.find((t) => t.id === splitTabId) ?? null : null;

  // Global IDE keyboard shortcuts: Cmd/Ctrl+W close tab, Cmd/Ctrl+T new query tab
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isModKey(e)) return;
      const key = e.key.toLowerCase();
      if (key === "w" && activeTabId) {
        e.preventDefault();
        closeTab(activeTabId);
      } else if (key === "t" && activeSession) {
        e.preventDefault();
        openQueryTab({
          sessionId: activeSession.sessionId,
          connectionId: activeSession.connectionId,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTabId, activeSession, closeTab, openQueryTab]);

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
            <div className="flex items-center gap-1.5 rounded bg-surface-muted px-2 py-0.5">
              <span className="h-2 w-2 rounded-full bg-success" />
              <span className="font-medium">{activeSession.connectionName}</span>
              <span className="text-[10px] uppercase text-muted">{activeSession.engine}</span>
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

          <Button
            variant="ghost"
            size="xs"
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
              {/* Tab Bar */}
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-surface px-1 select-none">
                <div className="flex flex-1 items-center gap-0.5 overflow-x-auto">
                  {tabs.map((tab) => {
                    const isActive = tab.id === activeTabId;
                    const isSplit = tab.id === splitTabId;
                    return (
                      <div
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)}
                        className={cn(
                          "group flex h-7 max-w-52 shrink-0 cursor-pointer items-center gap-1.5 rounded-t border-x border-t px-2.5 text-xs",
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
                        <span className="truncate">
                          {tab.title}
                          {tab.dirty ? " •" : ""}
                        </span>
                        {isSplit && <Badge variant="dev">Split</Badge>}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeTab(tab.id);
                          }}
                          className="ml-0.5 rounded p-0.5 opacity-60 hover:bg-surface-muted hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {tabs.length >= 2 && activeTab && (
                  <Button
                    variant={splitTab ? "primary" : "ghost"}
                    size="xs"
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

              {/* Active Tab(s) Content */}
              <div className="min-h-0 flex-1">
                {!activeTab ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-muted">
                    <Database className="h-12 w-12 opacity-20" />
                    <div>
                      <h2 className="text-sm font-semibold text-foreground">
                        Welcome to plc-db-gui
                      </h2>
                      <p className="mt-1 text-xs">
                        Connect to a database in the Explorer or press{" "}
                        <kbd className="rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px]">
                          {formatShortcut("K")}
                        </kbd>{" "}
                        to open the Command Palette.
                      </p>
                    </div>
                    <Button variant="primary" onClick={() => openConnectionModal(null)}>
                      <Plus className="h-3.5 w-3.5" /> Add Connection
                    </Button>
                  </div>
                ) : splitTab && splitTab.id !== activeTab.id ? (
                  <PanelGroup direction="horizontal">
                    <Panel minSize={30}>{renderTabBody(activeTab, isDark)}</Panel>
                    <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />
                    <Panel minSize={30}>{renderTabBody(splitTab, isDark)}</Panel>
                  </PanelGroup>
                ) : (
                  renderTabBody(activeTab, isDark)
                )}
              </div>
            </div>
          </Panel>
        </PanelGroup>
      </div>

      {/* Bottom Status Bar */}
      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-surface px-3 text-[11px] text-muted select-none">
        <div className="truncate">{statusMessage}</div>
        <div className="flex items-center gap-3">
          {activeSession?.serverVersion && (
            <span className="max-w-72 truncate">{activeSession.serverVersion}</span>
          )}
          <span>{tabs.length} open tab(s)</span>
        </div>
      </footer>
    </div>
  );
}
