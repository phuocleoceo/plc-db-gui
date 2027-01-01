import { formatShortcut, modKeyLabel } from "../../lib/shortcuts";
import { useUiStore } from "../../stores/useUiStore";
import { ModalDialog } from "../ui/primitives";

interface ShortcutGroup {
  heading: string;
  items: { keys: string; desc: string }[];
}

function buildShortcutGroups(): ShortcutGroup[] {
  return [
    {
      heading: "Navigation & Tabs",
      items: [
        { keys: formatShortcut("K"), desc: "Open Command Palette" },
        { keys: `Shift+${formatShortcut("F")}`, desc: "Global Schema & Data Search" },
        { keys: formatShortcut("B"), desc: "Toggle Explorer Sidebar" },
        { keys: formatShortcut("T"), desc: "New SQL Query Tab" },
        { keys: formatShortcut("W"), desc: "Close active tab" },
        { keys: `Shift+${formatShortcut("T")}`, desc: "Reopen last closed tab" },
        { keys: `${modKeyLabel}+1–9`, desc: "Switch to tab 1–8 (9 = last tab)" },
        { keys: "Right-Click Tab", desc: "Pin, split, close others / left / right / all" },
        { keys: "Middle-Click Tab", desc: "Quickly close unpinned tab" },
      ],
    },
    {
      heading: "Zoom & View",
      items: [
        { keys: formatShortcut("="), desc: "Zoom In (increase UI scale)" },
        { keys: formatShortcut("-"), desc: "Zoom Out (decrease UI scale)" },
        { keys: formatShortcut("0"), desc: "Reset UI Zoom to 100%" },
        { keys: `${modKeyLabel}+Scroll`, desc: "Zoom In / Out with mouse wheel" },
        { keys: "?", desc: "Open Keyboard Shortcuts" },
      ],
    },
    {
      heading: "SQL & Data Editing",
      items: [
        { keys: formatShortcut("Enter"), desc: "Run statement / selection" },
        { keys: `Shift+${formatShortcut("Enter")}`, desc: "Run full SQL script" },
        { keys: formatShortcut("S"), desc: "Save script or commit changes" },
        { keys: "Esc", desc: "Cancel running query or close dialog" },
      ],
    },
  ];
}

export function ShortcutsModal() {
  const open = useUiStore((s) => s.shortcutsOpen);
  const setOpen = useUiStore((s) => s.setShortcutsOpen);

  const groups = buildShortcutGroups();

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title="Keyboard Shortcuts"
      description="Quick reference for DB Gui navigation, tabs, zoom, and SQL execution."
      className="max-w-lg"
    >
      <div className="space-y-4">
        {groups.map((group) => (
          <div key={group.heading} className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              {group.heading}
            </div>
            <div className="space-y-1.5">
              {group.items.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center justify-between gap-3 rounded border border-border/70 bg-background/60 px-3 py-1.5 text-xs"
                >
                  <span className="text-foreground/90">{item.desc}</span>
                  <kbd className="shrink-0 rounded border border-border bg-surface-muted px-2 py-0.5 text-[11px] text-foreground">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </ModalDialog>
  );
}
