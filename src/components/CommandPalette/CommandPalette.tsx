import { Command } from "cmdk";
import {
  Database,
  FileCode2,
  FileUp,
  Moon,
  Plus,
  RotateCcw,
  Rows3,
  Search,
  Sun,
  Table2,
} from "lucide-react";
import { useEffect } from "react";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useSchemaStore } from "../../stores/useSchemaStore";
import { useUiStore } from "../../stores/useUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const openConnectionModal = useUiStore((s) => s.openConnectionModal);
  const openImportExportModal = useUiStore((s) => s.openImportExportModal);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);

  const connections = useConnectionStore((s) => s.connections);
  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const connect = useConnectionStore((s) => s.connect);
  const selectSession = useConnectionStore((s) => s.selectSession);

  const schemaBySession = useSchemaStore((s) => s.bySession);
  const openTableTab = useWorkspaceStore((s) => s.openTableTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const closedTabs = useWorkspaceStore((s) => s.closedTabs);
  const reopenLastClosedTab = useWorkspaceStore((s) => s.reopenLastClosedTab);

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

  if (!open) return null;

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const activeTables = selectedSessionId
    ? schemaBySession[selectedSessionId]?.cache?.tables ?? []
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-[14vh]"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <Command className="flex flex-col">
          <div className="flex items-center border-b border-border px-3">
            <Search className="mr-2 h-4 w-4 text-muted" />
            <Command.Input
              autoFocus
              placeholder="Jump to table, switch connection, or run command..."
              className="h-10 w-full bg-transparent text-sm text-foreground placeholder:text-muted focus:outline-none"
            />
          </div>

          <Command.List className="max-h-80 overflow-y-auto p-1.5 text-xs">
            <Command.Empty className="py-6 text-center text-muted">
              No matching commands or objects.
            </Command.Empty>

            <Command.Group heading="Quick Actions" className="px-2 py-1 text-[11px] font-semibold text-muted">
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
                  setTheme(theme === "dark" ? "light" : "dark");
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
              >
                {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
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

              {closedTabs.length > 0 && (
                <Command.Item
                  onSelect={() => {
                    reopenLastClosedTab();
                    setOpen(false);
                  }}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-foreground aria-selected:bg-surface-muted"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-muted" />
                  Reopen Last Closed Tab ({closedTabs[0].title})
                </Command.Item>
              )}
            </Command.Group>

            {activeSession && activeTables.length > 0 && (
              <Command.Group heading="Tables" className="mt-1 px-2 py-1 text-[11px] font-semibold text-muted">
                {activeTables.slice(0, 60).map((t) => (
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
                    <span className="text-[10px] text-muted">{t.columns.length} cols</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {connections.length > 0 && (
              <Command.Group heading="Connections" className="mt-1 px-2 py-1 text-[11px] font-semibold text-muted">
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
                          await connect(conn.id);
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
      </div>
    </div>
  );
}
