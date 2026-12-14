import { useEffect, useState } from "react";
import { CommandPalette } from "./components/CommandPalette/CommandPalette";
import { AppShell } from "./components/Layout/AppShell";
import { DangerConfirmDialog } from "./components/Modals/DangerConfirmDialog";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useUiStore } from "./stores/useUiStore";
import { ConnectionModal } from "./views/ConnectionModal";
import { ImportExportModal } from "./views/ImportExportModal";

export function App() {
  const theme = useUiStore((s) => s.theme);
  const loadConnections = useConnectionStore((s) => s.loadConnections);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const isDark = theme === "dark" || (theme === "system" && systemDark);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark);
  }, [isDark]);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  return (
    <>
      <AppShell isDark={isDark} />
      <CommandPalette />
      <ConnectionModal />
      <ImportExportModal />
      <DangerConfirmDialog />
    </>
  );
}

export default App;
