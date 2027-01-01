import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Activity,
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronDown,
  Columns2,
  Copy,
  Database,
  FileCode2,
  Layers,
  Network,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Table2,
  Trash2,
  Wand2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { formatShortcut } from "../../lib/shortcuts";
import { useChangesetStore } from "../../stores/useChangesetStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { useDiagramStore } from "../../stores/useDiagramStore";
import { useUiStore } from "../../stores/useUiStore";
import {
  useWorkspaceStore,
  type BatchCloseResult,
  type WorkspaceTab,
} from "../../stores/useWorkspaceStore";
import { Badge, Button } from "../ui/primitives";

interface ContextMenuState {
  tabId: string | null;
  x: number;
  y: number;
}

interface TabBarProps {
  onRequestCloseTab: (tabId: string) => void;
}

function getTabIcon(kind: WorkspaceTab["kind"]) {
  switch (kind) {
    case "table":
      return <Table2 className="h-3 w-3 shrink-0 text-primary" />;
    case "query":
      return <FileCode2 className="h-3 w-3 shrink-0 text-emerald-500" />;
    case "structure":
      return <Wrench className="h-3 w-3 shrink-0 text-amber-500" />;
    case "redis":
    case "mongo":
      return <Database className="h-3 w-3 shrink-0 text-sky-500" />;
    case "diagram":
      return <Network className="h-3 w-3 shrink-0 text-violet-500" />;
    case "monitor":
      return <Activity className="h-3 w-3 shrink-0 text-emerald-500" />;
    case "builder":
      return <Wand2 className="h-3 w-3 shrink-0 text-primary" />;
  }
}

/** Memoized: props are stable, so parent (AppShell) re-renders skip it. */
export const TabBar = memo(function TabBar({ onRequestCloseTab }: TabBarProps) {
  const tabBarRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const tabs = useWorkspaceStore((s) => s.tabs);
  const closedTabs = useWorkspaceStore((s) => s.closedTabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const splitTabId = useWorkspaceStore((s) => s.splitTabId);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const pinTab = useWorkspaceStore((s) => s.pinTab);
  const togglePinTab = useWorkspaceStore((s) => s.togglePinTab);
  const reorderTabs = useWorkspaceStore((s) => s.reorderTabs);
  const toggleSplitTab = useWorkspaceStore((s) => s.toggleSplitTab);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);
  const reopenLastClosedTab = useWorkspaceStore((s) => s.reopenLastClosedTab);
  const closeOtherTabs = useWorkspaceStore((s) => s.closeOtherTabs);
  const closeTabsToLeft = useWorkspaceStore((s) => s.closeTabsToLeft);
  const closeTabsToRight = useWorkspaceStore((s) => s.closeTabsToRight);
  const closeConnectionTabs = useWorkspaceStore((s) => s.closeConnectionTabs);
  const closeAllTabs = useWorkspaceStore((s) => s.closeAllTabs);

  const activeSessions = useConnectionStore((s) => s.activeSessions);
  const selectedSessionId = useConnectionStore((s) => s.selectedSessionId);
  const connections = useConnectionStore((s) => s.connections);

  const discardChangesetTab = useChangesetStore((s) => s.discardTab);
  const discardDiagramTab = useDiagramStore((s) => s.discardTab);
  const pushToast = useUiStore((s) => s.pushToast);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);

  const activeSession = selectedSessionId ? activeSessions[selectedSessionId] : undefined;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const splitTab = splitTabId ? tabs.find((t) => t.id === splitTabId) ?? null : null;

  const targetIndex =
    contextMenu && contextMenu.tabId ? tabs.findIndex((tb) => tb.id === contextMenu.tabId) : -1;
  const targetTab = targetIndex >= 0 ? tabs[targetIndex] : null;
  const isBarContextMenu = Boolean(contextMenu && contextMenu.tabId === null);

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleBatchCloseResult = useCallback(
    (result: BatchCloseResult) => {
      for (const id of result.closedIds) {
        discardChangesetTab(id);
        discardDiagramTab(id);
      }
      if (result.skippedDirtyCount > 0) {
        pushToast({
          kind: "warning",
          title: `Kept ${result.skippedDirtyCount} unsaved tab${result.skippedDirtyCount > 1 ? "s" : ""} open`,
          detail: "Save or close dirty tabs individually to avoid losing changes.",
        });
      }
    },
    [discardChangesetTab, discardDiagramTab, pushToast],
  );

  useEffect(() => {
    if (contextMenu && contextMenu.tabId !== null && targetIndex === -1) {
      setContextMenu(null);
    }
  }, [contextMenu, targetIndex]);

  useLayoutEffect(() => {
    if (!contextMenu || (!targetTab && !isBarContextMenu)) {
      setMenuPosition(null);
      return;
    }
    const menuEl = menuRef.current;
    const padding = 8;
    const width = menuEl?.offsetWidth ?? 230;
    const height = menuEl?.offsetHeight ?? 290;
    const maxLeft = Math.max(padding, window.innerWidth - width - padding);
    const maxTop = Math.max(padding, window.innerHeight - height - padding);
    setMenuPosition({
      left: Math.min(Math.max(padding, contextMenu.x), maxLeft),
      top: Math.min(Math.max(padding, contextMenu.y), maxTop),
    });
  }, [contextMenu, targetTab, isBarContextMenu]);

  useEffect(() => {
    if (!contextMenu) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        return;
      }
      setContextMenu(null);
    };

    const handleContextMenu = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        e.preventDefault();
        return;
      }
      setContextMenu(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setContextMenu(null);
        return;
      }
      if (!menuRef.current) return;
      const items = Array.from(
        menuRef.current.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitem"]:not(:disabled)',
        ),
      );
      if (items.length === 0) return;

      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
        items[nextIdx]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const nextIdx =
          currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
        items[nextIdx]?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    };

    const handleWindowDismiss = () => setContextMenu(null);

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("contextmenu", handleContextMenu, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleWindowDismiss);
    window.addEventListener("resize", handleWindowDismiss);

    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("contextmenu", handleContextMenu, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleWindowDismiss);
      window.removeEventListener("resize", handleWindowDismiss);
    };
  }, [contextMenu]);

  const hasClosedHistory = closedTabs.length > 0;
  const hasAnyUnpinned = tabs.some((tb) => !tb.pinned);
  const hasOtherUnpinned = targetTab
    ? tabs.some((tb) => tb.id !== targetTab.id && !tb.pinned)
    : false;
  const hasLeftUnpinned =
    targetIndex > 0 ? tabs.slice(0, targetIndex).some((tb) => !tb.pinned) : false;
  const hasRightUnpinned =
    targetIndex >= 0 && targetIndex < tabs.length - 1
      ? tabs.slice(targetIndex + 1).some((tb) => !tb.pinned)
      : false;
  const hasOtherConnections = targetTab
    ? tabs.some((tb) => tb.connectionId !== targetTab.connectionId)
    : false;
  const hasConnectionUnpinned = targetTab
    ? tabs.some((tb) => tb.connectionId === targetTab.connectionId && !tb.pinned)
    : false;
  const showCloseConnection = Boolean(targetTab && hasOtherConnections);

  const targetConnectionName = targetTab
    ? (activeSessions[targetTab.sessionId]?.connectionName ??
      connections.find((c) => c.id === targetTab.connectionId)?.name ??
      "Connection")
    : "";

  const draggingTab = draggingTabId
    ? (tabs.find((tb) => tb.id === draggingTabId) ?? null)
    : null;

  const menuItemClass =
    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors outline-none hover:bg-surface-muted focus-visible:bg-surface-muted disabled:opacity-40 disabled:hover:bg-transparent";
  const dangerMenuItemClass =
    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors outline-none hover:bg-danger/15 hover:text-danger focus-visible:bg-danger/15 focus-visible:text-danger disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-foreground";

  const reopenShortcut = `⇧${formatShortcut("T")}`;
  const closeShortcut = formatShortcut("W");

  return (
    <>
      {tabs.length === 0 ? (
        <div
          onContextMenu={(e) => {
            if (!hasClosedHistory && !activeSession) return;
            e.preventDefault();
            setContextMenu({ tabId: null, x: e.clientX, y: e.clientY });
          }}
          className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-surface px-3 text-xs text-muted select-none"
        >
          <span>No open tabs</span>
          <div className="flex items-center gap-1.5">
            {hasClosedHistory && (
              <button
                type="button"
                onClick={reopenLastClosedTab}
                title={`Reopen Last Closed Tab (${reopenShortcut})`}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted hover:bg-surface-muted hover:text-foreground"
              >
                <RotateCcw className="h-3 w-3" />
                Reopen Closed Tab
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-surface px-1 select-none">
          <div
            ref={tabBarRef}
            role="tablist"
            aria-label="Open workspace tabs"
            onScroll={closeContextMenu}
            onWheel={(e) => {
              if (e.metaKey || e.ctrlKey) return;
              if (tabBarRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                tabBarRef.current.scrollLeft += e.deltaY;
              }
            }}
            onContextMenu={(e) => {
              if (e.target !== e.currentTarget) return;
              e.preventDefault();
              setContextMenu({ tabId: null, x: e.clientX, y: e.clientY });
            }}
            className="flex flex-1 items-center gap-0.5 overflow-x-auto"
          >
            {tabs.map((tab) => {
              const isActive = tab.id === activeTabId;
              const isSplit = tab.id === splitTabId;
              const isMenuTarget = contextMenu?.tabId === tab.id;
              const isDragging = draggingTabId === tab.id;
              const canDropHere =
                Boolean(draggingTab) &&
                draggingTab?.id !== tab.id &&
                Boolean(draggingTab?.pinned) === Boolean(tab.pinned);
              const isDragOver = dragOverTabId === tab.id && canDropHere;
              const session = activeSessions[tab.sessionId];
              const tabColor = session?.color;
              const connName =
                session?.connectionName ??
                connections.find((c) => c.id === tab.connectionId)?.name;

              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  draggable
                  title={`${connName ? `${connName} / ` : ""}${tab.title}${tab.pinned ? " (Pinned)" : ""}${tab.dirty ? " • Unsaved" : ""}`}
                  onClick={() => setActiveTab(tab.id)}
                  onDoubleClick={() => pinTab(tab.id)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                    }
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1 && !tab.pinned) {
                      e.preventDefault();
                      onRequestCloseTab(tab.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setContextMenu({ tabId: tab.id, x: e.clientX, y: e.clientY });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActiveTab(tab.id);
                    }
                  }}
                  onDragStart={(e) => {
                    setDraggingTabId(tab.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", tab.id);
                  }}
                  onDragOver={(e) => {
                    if (!canDropHere) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOverTabId !== tab.id) {
                      setDragOverTabId(tab.id);
                    }
                  }}
                  onDragLeave={() => {
                    if (dragOverTabId === tab.id) {
                      setDragOverTabId(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const sourceId = draggingTabId ?? e.dataTransfer.getData("text/plain");
                    if (sourceId && sourceId !== tab.id) {
                      reorderTabs(sourceId, tab.id);
                    }
                    setDraggingTabId(null);
                    setDragOverTabId(null);
                  }}
                  onDragEnd={() => {
                    setDraggingTabId(null);
                    setDragOverTabId(null);
                  }}
                  style={tabColor ? { borderTop: `2px solid ${tabColor}` } : undefined}
                  className={cn(
                    "group relative flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-t border-x border-t px-2.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-primary/50",
                    tab.pinned ? "max-w-44" : "max-w-52",
                    isActive
                      ? "border-border bg-background font-medium text-foreground"
                      : "border-transparent text-muted hover:bg-surface-muted/70 hover:text-foreground",
                    isMenuTarget && "ring-1 ring-inset ring-primary/60",
                    isDragging && "opacity-50",
                    isDragOver && "border-l-2 border-l-primary",
                  )}
                >
                  {getTabIcon(tab.kind)}
                  <span className={cn("truncate", tab.isPreview && "italic")}>{tab.title}</span>
                  {tab.dirty && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                      title="Unsaved changes"
                      aria-label="Unsaved changes"
                    />
                  )}
                  {isSplit && <Badge variant="dev">Split</Badge>}
                  {tab.pinned ? (
                    <button
                      type="button"
                      title="Unpin tab"
                      aria-label={`Unpin ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePinTab(tab.id);
                      }}
                      className="ml-0.5 rounded p-0.5 text-primary opacity-80 hover:bg-surface-muted hover:opacity-100"
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Close ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestCloseTab(tab.id);
                      }}
                      className="ml-0.5 rounded p-0.5 opacity-60 hover:bg-surface-muted hover:opacity-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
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
                  <DropdownMenu.Content className="z-50 max-h-72 min-w-52 overflow-y-auto rounded-md border border-border bg-surface p-1 text-xs shadow-lg">
                    {tabs.map((t) => (
                      <DropdownMenu.Item
                        key={t.id}
                        onSelect={() => setActiveTab(t.id)}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-surface-muted focus:outline-none",
                          t.id === activeTabId && "bg-primary/10 font-semibold text-primary",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {t.pinned && <Pin className="h-3 w-3 shrink-0 text-primary" />}
                          <span className={cn("truncate", t.isPreview && "italic")}>
                            {t.title}
                          </span>
                        </span>
                        {t.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />}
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
      )}

      {contextMenu &&
        (targetTab || isBarContextMenu) &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={targetTab ? `Tab actions for ${targetTab.title}` : "Tab bar actions"}
            style={{
              left: `${menuPosition?.left ?? contextMenu.x}px`,
              top: `${menuPosition?.top ?? contextMenu.y}px`,
            }}
            className="fixed z-50 min-w-[228px] rounded-lg border border-border bg-surface p-1 text-foreground shadow-xl select-none"
          >
            {targetTab ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    togglePinTab(targetTab.id);
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  {targetTab.pinned ? (
                    <PinOff className="h-3.5 w-3.5 shrink-0 text-muted" />
                  ) : (
                    <Pin className="h-3.5 w-3.5 shrink-0 text-muted" />
                  )}
                  <span className="flex-1">{targetTab.pinned ? "Unpin Tab" : "Pin Tab"}</span>
                </button>

                {tabs.length >= 2 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      if (splitTabId === targetTab.id) {
                        toggleSplitTab(null);
                      } else {
                        if (activeTabId === targetTab.id) {
                          const other = tabs.find((t) => t.id !== targetTab.id);
                          if (other) setActiveTab(other.id);
                        }
                        toggleSplitTab(targetTab.id);
                      }
                      closeContextMenu();
                    }}
                    className={menuItemClass}
                  >
                    <Columns2 className="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span className="flex-1">
                      {splitTabId === targetTab.id ? "Close Split Pane" : "Open in Split Pane"}
                    </span>
                  </button>
                )}

                <div role="separator" className="my-1 border-t border-border" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onRequestCloseTab(targetTab.id);
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <X className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Close</span>
                  <span className="text-[10px] text-muted">{closeShortcut}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasOtherUnpinned}
                  onClick={() => {
                    handleBatchCloseResult(closeOtherTabs(targetTab.id));
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Close Other Tabs</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasLeftUnpinned}
                  onClick={() => {
                    handleBatchCloseResult(closeTabsToLeft(targetTab.id));
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <ArrowLeftToLine className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Close Tabs to the Left</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasRightUnpinned}
                  onClick={() => {
                    handleBatchCloseResult(closeTabsToRight(targetTab.id));
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <ArrowRightToLine className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Close Tabs to the Right</span>
                </button>

                <div role="separator" className="my-1 border-t border-border" />

                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasClosedHistory}
                  onClick={() => {
                    reopenLastClosedTab();
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Reopen Closed Tab</span>
                  <span className="text-[10px] text-muted">{reopenShortcut}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const copyValue = targetTab.table
                      ? targetTab.schema
                        ? `${targetTab.schema}.${targetTab.table}`
                        : targetTab.table
                      : targetTab.title;
                    void navigator.clipboard?.writeText(copyValue);
                    pushToast({
                      kind: "success",
                      title: targetTab.table ? "Copied table name" : "Copied tab title",
                      detail: copyValue,
                    });
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <Copy className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1 truncate">
                    {targetTab.table ? "Copy Table Name" : "Copy Tab Name"}
                  </span>
                </button>

                <div role="separator" className="my-1 border-t border-border" />

                {showCloseConnection && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!hasConnectionUnpinned}
                    onClick={() => {
                      handleBatchCloseResult(closeConnectionTabs(targetTab.connectionId));
                      closeContextMenu();
                    }}
                    className={menuItemClass}
                  >
                    <Layers className="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span className="flex-1 truncate">
                      Close Connection Tabs ({targetConnectionName})
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasAnyUnpinned}
                  onClick={() => {
                    handleBatchCloseResult(closeAllTabs());
                    closeContextMenu();
                  }}
                  className={dangerMenuItemClass}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="flex-1">Close All Tabs</span>
                </button>
              </>
            ) : (
              <>
                {activeSession && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      openQueryTab({
                        sessionId: activeSession.sessionId,
                        connectionId: activeSession.connectionId,
                      });
                      closeContextMenu();
                    }}
                    className={menuItemClass}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span className="flex-1">New SQL Query Tab</span>
                    <span className="text-[10px] text-muted">{formatShortcut("T")}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasClosedHistory}
                  onClick={() => {
                    reopenLastClosedTab();
                    closeContextMenu();
                  }}
                  className={menuItemClass}
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0 text-muted" />
                  <span className="flex-1">Reopen Closed Tab</span>
                  <span className="text-[10px] text-muted">{reopenShortcut}</span>
                </button>
                {tabs.length > 0 && (
                  <>
                    <div role="separator" className="my-1 border-t border-border" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!hasAnyUnpinned}
                      onClick={() => {
                        handleBatchCloseResult(closeAllTabs());
                        closeContextMenu();
                      }}
                      className={dangerMenuItemClass}
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="flex-1">Close All Tabs</span>
                    </button>
                  </>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
});
