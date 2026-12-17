import {
  HelpCircle,
  Moon,
  PanelLeft,
  Rows3,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { memo } from "react";
import type { ActiveSessionInfo } from "../../lib/bindings";
import { formatShortcut } from "../../lib/shortcuts";
import { MAX_UI_ZOOM, MIN_UI_ZOOM, useUiStore } from "../../stores/useUiStore";
import { TransactionControls } from "../Transaction/TransactionControls";
import { Badge } from "../ui/primitives";

interface StatusBarProps {
  isDark: boolean;
  activeSession?: ActiveSessionInfo;
  activeConnColor: string | null;
  openTabCount: number;
}

/** Memoized: props are stable, so parent (AppShell) re-renders skip it. */
export const StatusBar = memo(function StatusBar({
  isDark,
  activeSession,
  activeConnColor,
  openTabCount,
}: StatusBarProps) {
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const density = useUiStore((s) => s.density);
  const setDensity = useUiStore((s) => s.setDensity);
  const setTheme = useUiStore((s) => s.setTheme);
  const uiZoom = useUiStore((s) => s.uiZoom);
  const zoomIn = useUiStore((s) => s.zoomIn);
  const zoomOut = useUiStore((s) => s.zoomOut);
  const resetZoom = useUiStore((s) => s.resetZoom);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen);
  const statusMessage = useUiStore((s) => s.statusMessage);

  return (
    <footer
      style={activeConnColor ? { borderTop: `2px solid ${activeConnColor}` } : undefined}
      className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-2.5 text-[11px] text-muted select-none"
    >
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={toggleSidebar}
          title={`${sidebarCollapsed ? "Expand" : "Collapse"} Sidebar (${formatShortcut("B")})`}
          aria-label={`${sidebarCollapsed ? "Expand" : "Collapse"} Sidebar`}
          className="rounded p-0.5 hover:bg-surface-muted hover:text-foreground"
        >
          <PanelLeft className="h-3.5 w-3.5" />
        </button>

        {activeSession && (
          <>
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
            <span className="max-w-36 truncate font-medium text-foreground">
              {activeSession.connectionName}
            </span>
            {activeSession.readOnly ? (
              <span className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                <ShieldCheck className="h-3 w-3" /> Read-Only
              </span>
            ) : activeSession.environment === "prod" ? (
              <span className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:text-red-400">
                <ShieldAlert className="h-3 w-3" /> Writable
              </span>
            ) : null}
            <TransactionControls sessionId={activeSession.sessionId} compact />
            <span className="hidden md:inline text-border">|</span>
          </>
        )}

        <span className="truncate">{statusMessage}</span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {activeSession?.serverVersion && (
          <span className="hidden max-w-52 truncate lg:inline opacity-80">
            {activeSession.serverVersion}
          </span>
        )}

        <span className="hidden sm:inline opacity-80">{openTabCount} tab(s)</span>

        <button
          type="button"
          onClick={() => setDensity(density === "compact" ? "comfortable" : "compact")}
          title={`Density: ${density} (click to toggle)`}
          aria-label={`Switch to ${density === "compact" ? "comfortable" : "compact"} density`}
          className="hidden md:inline-flex items-center gap-1 rounded px-1.5 py-0.5 capitalize hover:bg-surface-muted hover:text-foreground"
        >
          <Rows3 className="h-3 w-3" />
          <span>{density}</span>
        </button>

        <button
          type="button"
          onClick={() => setTheme(isDark ? "light" : "dark")}
          title={isDark ? "Switch to Light Theme" : "Switch to Dark Theme"}
          aria-label={isDark ? "Switch to Light Theme" : "Switch to Dark Theme"}
          className="rounded p-1 hover:bg-surface-muted hover:text-foreground"
        >
          {isDark ? <Sun className="h-3 w-3" /> : <Moon className="h-3 w-3" />}
        </button>

        {/* UI Zoom Controls */}
        <div
          role="group"
          aria-label="UI Zoom Controls"
          className="flex items-center gap-0.5 rounded border border-border/80 bg-background/70 px-1 py-0.5"
        >
          <button
            type="button"
            onClick={zoomOut}
            disabled={uiZoom <= MIN_UI_ZOOM}
            title={`Zoom Out (${formatShortcut("-")})`}
            aria-label="Zoom Out"
            className="rounded p-0.5 hover:bg-surface-muted hover:text-foreground disabled:opacity-35"
          >
            <ZoomOut className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={resetZoom}
            title={`Reset Zoom to 100% (${formatShortcut("0")})`}
            aria-label={`Reset UI Zoom, currently ${Math.round(uiZoom * 100)}%`}
            className="min-w-[36px] rounded px-1 text-center tabular-nums text-[10px] hover:bg-surface-muted hover:text-foreground"
          >
            {Math.round(uiZoom * 100)}%
          </button>
          <button
            type="button"
            onClick={zoomIn}
            disabled={uiZoom >= MAX_UI_ZOOM}
            title={`Zoom In (${formatShortcut("+")})`}
            aria-label="Zoom In"
            className="rounded p-0.5 hover:bg-surface-muted hover:text-foreground disabled:opacity-35"
          >
            <ZoomIn className="h-3 w-3" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={`Command Palette (${formatShortcut("K")})`}
          className="hidden sm:inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-muted hover:text-foreground"
        >
          <Search className="h-3 w-3" />
          <span className="text-[10px]">{formatShortcut("K")}</span>
        </button>

        <button
          type="button"
          onClick={() => setShortcutsOpen(true)}
          title="Keyboard Shortcuts (?)"
          aria-label="Keyboard Shortcuts"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-muted hover:text-foreground"
        >
          <HelpCircle className="h-3 w-3" />
          <span className="hidden md:inline">Shortcuts</span>
        </button>
      </div>
    </footer>
  );
});
