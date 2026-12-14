export const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

export const modKeyLabel = isMac ? "⌘" : "Ctrl";

export function isModKey(e: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

export function formatShortcut(key: string): string {
  return `${modKeyLabel}+${key}`;
}
