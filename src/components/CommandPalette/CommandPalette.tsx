import * as Dialog from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import {
  Activity,
  Database,
  DatabaseBackup,
  FileCode2,
  FileUp,
  GitCompare,
  GitCompareArrows,
  Keyboard,
  Moon,
  Network,
  PanelLeft,
  Plus,
  RotateCcw,
  Rows3,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Table2,
  Trash2,
  Wand2,
  Wrench,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { errorText } from "../../lib/format";
import { formatShortcut } from "../../lib/shortcuts";
import { useChangesetStore } from "../../stores/useChangesetStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setSchemaCompareOpen = useUiStore((s) => s.setSchemaCompareOpen);
  const setGlobalSearchOpen = useUiStore((s) => s.setGlobalSearchOpen);
  const setDataCompareOpen = useUiStore((s) => s.setDataCompareOpen);
  const setAuditLogOpen = useUiStore((s) => s.setAuditLogOpen);
  const openObjectDesignerModal = useUiStore((s) => s.openObjectDesignerModal);
  const openBackupRestoreModal = useUiStore((s) => s.openBackupRestoreModal);
  const openCreateTableModal = useUiStore((s) => s.openCreateTableModal);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);
  const uiZoom = useUiStore((s) => s.uiZoom);
  const zoomIn = useUiStore((s) => s.zoomIn);
  const zoomOut = useUiStore((s) => s.zoomOut);
  const resetZoom = useUiStore((s) => s.resetZoom);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const pushToast = useUiStore((s) => s.pushToast);

  const connections = useConnectionStore((s) => s.connections);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const connect = useConnectionStore((s) => s.connect);
  const selectSession = useConnectionStore((s) => s.selectSession);

  const schemaBySession = useSchemaStore((s) => s.bySession);
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const tabs = useWorkspaceStore((s) => s.tabs);
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openStructureTab = useWorkspaceStore((s) => s.openStructureTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const openDiagramTab = useWorkspaceStore((s) => s.openDiagramTab);
  const openMonitorTab = useWorkspaceStore((s) => s.openMonitorTab);
  const openQueryBuilderTab = useWorkspaceStore((s) => s.openQueryBuilderTab);
  const restoreDrafts = useWorkspaceStore((s) => s.restoreDrafts);
  const closedTabs = useWorkspaceStore((s) => s.closedTabs);
  const reopenLastClosedTab = useWorkspaceStore((s) => s.reopenLastClosedTab);
  const closeAllTabs = useWorkspaceStore((s) => s.closeAllTabs);
  const discardChangesetTab = useChangesetStore((s) => s.discardTab);

  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const activeTables = useMemo(
    () => (selectedSessionId ? (schemaBySession[selectedSessionId]?.cache?.tables ?? []) : []),
    [selectedSessionId, schemaBySession],
  );
  // P1-08: Filter across ALL tables first, then cap rendered items at 60.
  const filteredActiveTables = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return activeTables.slice(0, 60);
    return activeTables
      .filter((t) => {
        const full = t.schema ? `${t.schema}.${t.name}`.toLowerCase() : t.name.toLowerCase();
        return full.includes(q);
      })
      .slice(0, 60);
  }, [activeTables, search]);

  const isDarkEffective =
    theme === "dark" ||
    (theme === "system" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);

  const hasUnpinnedTabs = tabs.some((t) => !t.pinned);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-[14vh] z-50 w-full max-w-xl -translate-x-1/2 overflow-hidden rounded-xl border border-border bg-surface shadow-2xl focus:outline-none"
        >
          <Dialog.Title className="sr-only">Command Palette</Dialog.Title>
        <Command className="flex flex-col">
          <div className="flex items-center border-b border-border px-3">
            <Search className="mr-2 h-4 w-4 text-muted" />
            <Command.Input
              autoFocus
              value={search}
              onValueChange={setSearch}
              placeholder="Jump to table, switch connection, or run command..."
              className="h-10 w-full bg-transparent text-sm text-foreground placeholder:text-muted focus:outline-none"
            />
          </div>

          <Command.List className="max-h-80 overflow-y-auto p-1.5 text-xs">
            <Command.Empty className="py-6 text-center text-muted">
              No matching commands or objects.
            </Command.Empty>

            <Command.Group
              heading="Quick Actions"
              className="px-2 py-1 text-[11px] font-semibold text-muted"
            >
              <Command.Item
                onSelect={() => {
                  setOpen(false);
                  openConnectionModal(null);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <Plus className="h-3.5 w-3.5 text-primary" />
                New Database Connection
              </Command.Item>

              {activeSession && (
                <>
                  <Command.Item
                    onSelect={() => {
                      setOpen(false);
                      openQueryTab({
                        sessionId: activeSession.sessionId,
                        connectionId: activeSession.connectionId,
                      });
                    }}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                  >
                    <FileCode2 className="h-3.5 w-3.5 text-primary" />
                    New SQL Query Tab ({activeSession.connectionName})
                  </Command.Item>
                  {activeSession.engine !== "redis" && activeSession.engine !== "mongoDb" && (
                    <>
                      {!activeSession.readOnly && (
                        <Command.Item
                          onSelect={() => {
                            setOpen(false);
                            openCreateTableModal({
                              sessionId: activeSession.sessionId,
                              schema:
                                schemaBySession[activeSession.sessionId]?.schemas[0]?.name ?? null,
                            });
                          }}
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                        >
                          <Plus className="h-3.5 w-3.5 text-primary" />
                          Create Table ({activeSession.connectionName})
                        </Command.Item>
                      )}
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          openDiagramTab({
                            sessionId: activeSession.sessionId,
                            connectionId: activeSession.connectionId,
                          });
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <Network className="h-3.5 w-3.5 text-violet-500" />
                        New ER Diagram ({activeSession.connectionName})
                      </Command.Item>
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          openMonitorTab({
                            sessionId: activeSession.sessionId,
                            connectionId: activeSession.connectionId,
                            title: `Monitor: ${activeSession.connectionName}`,
                          });
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <Activity className="h-3.5 w-3.5 text-emerald-500" />
                        Server Monitor ({activeSession.connectionName})
                      </Command.Item>
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          setSchemaCompareOpen(true);
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <GitCompareArrows className="h-3.5 w-3.5 text-violet-500" />
                        Schema Compare / Diff...
                      </Command.Item>
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          setDataCompareOpen(true);
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <GitCompare className="h-3.5 w-3.5 text-primary" />
                        Data Compare (Row Diff)...
                      </Command.Item>
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          setGlobalSearchOpen(true);
                        }}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <span className="flex items-center gap-2">
                          <Search className="h-3.5 w-3.5 text-primary" />
                          Global Schema & Data Search
                        </span>
                        <kbd className="text-[10px] text-muted">⇧{formatShortcut("F")}</kbd>
                      </Command.Item>
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          openQueryBuilderTab({
                            sessionId: activeSession.sessionId,
                            connectionId: activeSession.connectionId,
                            title: `Query Builder: ${activeSession.connectionName}`,
                          });
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <Wand2 className="h-3.5 w-3.5 text-primary" />
                        Visual Query Builder ({activeSession.connectionName})
                      </Command.Item>
                      {!activeSession.readOnly && (
                        <Command.Item
                          onSelect={() => {
                            setOpen(false);
                            openObjectDesignerModal({
                              sessionId: activeSession.sessionId,
                              schema:
                                schemaBySession[activeSession.sessionId]?.schemas[0]?.name ?? null,
                            });
                          }}
                          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                          Visual Object Designer (View / Trigger / Function / Enum)...
                        </Command.Item>
                      )}
                      <Command.Item
                        onSelect={() => {
                          setOpen(false);
                          openBackupRestoreModal({
                            sessionId: activeSession.sessionId,
                            connectionId: activeSession.connectionId,
                          });
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                      >
                        <DatabaseBackup className="h-3.5 w-3.5 text-emerald-500" />
                        Native Backup & Restore CLI Helper...
                      </Command.Item>
                    </>
                  )}
                  <Command.Item
                    onSelect={() => {
                      setOpen(false);
                      openImportExportModal({
                        mode: "sqlFile",
                        sessionId: activeSession.sessionId,
                      });
                    }}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                  >
                    <FileUp className="h-3.5 w-3.5 text-primary" />
                    Run Large SQL File (Streaming)
                  </Command.Item>
                </>
              )}

              <Command.Item
                onSelect={() => {
                  toggleSidebar();
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <span className="flex items-center gap-2">
                  <PanelLeft className="h-3.5 w-3.5 text-muted" />
                  Toggle Explorer Sidebar
                </span>
                <kbd className="text-[10px] text-muted">{formatShortcut("B")}</kbd>
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  setTheme(isDarkEffective ? "light" : "dark");
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                {isDarkEffective ? (
                  <Sun className="h-3.5 w-3.5 text-muted" />
                ) : (
                  <Moon className="h-3.5 w-3.5 text-muted" />
                )}
                Toggle Light / Dark Theme
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  setDensity(density === "compact" ? "comfortable" : "compact");
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <Rows3 className="h-3.5 w-3.5 text-muted" />
                Toggle Density ({density === "compact" ? "Comfortable" : "Compact"})
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  zoomIn();
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <span className="flex items-center gap-2">
                  <ZoomIn className="h-3.5 w-3.5 text-muted" />
                  Zoom In (Current: {Math.round(uiZoom * 100)}%)
                </span>
                <kbd className="text-[10px] text-muted">{formatShortcut("=")}</kbd>
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  zoomOut();
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <span className="flex items-center gap-2">
                  <ZoomOut className="h-3.5 w-3.5 text-muted" />
                  Zoom Out (Current: {Math.round(uiZoom * 100)}%)
                </span>
                <kbd className="text-[10px] text-muted">{formatShortcut("-")}</kbd>
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  resetZoom();
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <span className="flex items-center gap-2">
                  <RotateCcw className="h-3.5 w-3.5 text-muted" />
                  Reset Zoom to 100%
                </span>
                <kbd className="text-[10px] text-muted">{formatShortcut("0")}</kbd>
              </Command.Item>

              {closedTabs.length > 0 && (
                <Command.Item
                  onSelect={() => {
                    reopenLastClosedTab();
                    setOpen(false);
                  }}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                >
                  <span className="flex items-center gap-2">
                    <RotateCcw className="h-3.5 w-3.5 text-muted" />
                    Reopen Last Closed Tab ({closedTabs[0].title})
                  </span>
                  <kbd className="text-[10px] text-muted">
                    ⇧{formatShortcut("T")}
                  </kbd>
                </Command.Item>
              )}

              {hasUnpinnedTabs && (
                <Command.Item
                  onSelect={() => {
                    const res = closeAllTabs();
                    for (const id of res.closedIds) {
                      discardChangesetTab(id);
                    }
                    if (res.skippedDirtyCount > 0) {
                      pushToast({
                        kind: "warning",
                        title: `Kept ${res.skippedDirtyCount} unsaved tab${res.skippedDirtyCount > 1 ? "s" : ""} open`,
                        detail: "Save or close dirty tabs individually to avoid losing changes.",
                      });
                    }
                    setOpen(false);
                  }}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                >
                  <Trash2 className="h-3.5 w-3.5 text-danger" />
                  Close All Unpinned Tabs
                </Command.Item>
              )}

              <Command.Item
                onSelect={() => {
                  setOpen(false);
                  setAuditLogOpen(true);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                Open Audit Log
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  setOpen(false);
                  setSettingsOpen(true);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <Settings className="h-3.5 w-3.5 text-muted" />
                Open Settings & Preferences
              </Command.Item>

              <Command.Item
                onSelect={() => {
                  setOpen(false);
                  setShortcutsOpen(true);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                <span className="flex items-center gap-2">
                  <Keyboard className="h-3.5 w-3.5 text-muted" />
                  Show Keyboard Shortcuts
                </span>
                <kbd className="text-[10px] text-muted">?</kbd>
              </Command.Item>
            </Command.Group>

            {activeSession && filteredActiveTables.length > 0 && (
              <Command.Group
                heading={`Tables (${activeTables.length})`}
                className="mt-1 px-2 py-1 text-[11px] font-semibold text-muted"
              >
                {filteredActiveTables.map((t) => (
                  <Command.Item
                    key={`${t.schema ?? ""}.${t.name}`}
                    value={`${t.schema ?? ""} ${t.name}`}
                    onSelect={() => {
                      setOpen(false);
                      openTableTab({
                        sessionId: activeSession.sessionId,
                        connectionId: activeSession.connectionId,
                        schema: t.schema ?? null,
                        table: t.name,
                      });
                    }}
                    className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                  >
                    <span className="flex items-center gap-2">
                      <Table2 className="h-3.5 w-3.5 text-muted" />
                      {t.schema ? `${t.schema}.${t.name}` : t.name}
                    </span>
                    <span className="flex items-center gap-2 text-[10px] text-muted">
                      <span>{t.columns.length} cols</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(false);
                          openStructureTab({
                            sessionId: activeSession.sessionId,
                            connectionId: activeSession.connectionId,
                            schema: t.schema ?? null,
                            table: t.name,
                          });
                        }}
                        className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] hover:border-primary hover:text-primary"
                        title="Open table structure without loading rows"
                      >
                        <Wrench className="h-2.5 w-2.5" /> Structure
                      </button>
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {connections.length > 0 && (
              <Command.Group
                heading="Connections"
                className="mt-1 px-2 py-1 text-[11px] font-semibold text-muted"
              >
                {connections.map((conn) => {
                  const existing = Object.values(activeSessions).find(
                    (s) => s.connectionId === conn.id,
                  );
                  return (
                    <Command.Item
                      key={conn.id}
                      value={`${conn.name} ${conn.engine}`}
                      onSelect={async () => {
                        setOpen(false);
                        if (existing) {
                          selectSession(existing.sessionId);
                        } else {
                          try {
                            const session = await connect(conn.id);
                            if (session.engine !== "redis") {
                              void loadSessionMetadata(session.sessionId);
                            }
                            void restoreDrafts(session.sessionId, conn.id);
                            pushToast({ kind: "success", title: `Connected to ${conn.name}` });
                          } catch (err) {
                            pushToast({
                              kind: "error",
                              title: `Failed to connect to ${conn.name}`,
                              detail: errorText(err),
                            });
                          }
                        }
                      }}
                      className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                    >
                      <span className="flex items-center gap-2">
                        <Database className="h-3.5 w-3.5 text-primary" />
                        {conn.name}
                      </span>
                      <span className="text-[10px] uppercase text-muted">
                        {existing ? "Connected" : conn.engine}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}
          </Command.List>
        </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
