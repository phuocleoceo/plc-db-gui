import { lazy, Suspense, useEffect, useState } from "react";
import { CommandPalette } from "./components/CommandPalette/CommandPalette";
import { AppShell } from "./components/Layout/AppShell";
import { CloseTabDialog } from "./components/Modals/CloseTabDialog";
import { DangerConfirmDialog } from "./components/Modals/DangerConfirmDialog";
import { ShortcutsModal } from "./components/Modals/ShortcutsModal";
import { ToastContainer } from "./components/Modals/ToastContainer";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useUiStore } from "./stores/useUiStore";

// U-13: Lazy-load heavy modal chunks so cold start stays < 800ms & initial chunk < 400KB gzip
const ConnectionModal = lazy(() =>
  import("./views/ConnectionModal").then((m) => ({ default: m.ConnectionModal })),
);
const ImportExportModal = lazy(() =>
  import("./views/ImportExportModal").then((m) => ({ default: m.ImportExportModal })),
);

export function App() {
  const theme = useUiStore((s) => s.theme);
  const connectionModalOpen = useUiStore((s) => s.connectionModalOpen);
  const importExportTarget = useUiStore((s) => s.importExportTarget);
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

  // Hydrate persisted UI zoom on startup
  useEffect(() => {
    const initialZoom = useUiStore.getState().uiZoom;
    useUiStore.getState().setUiZoom(initialZoom, { persist: false });
  }, []);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  return (
    <>
      <AppShell isDark={isDark} />
      <CommandPalette />
      <ShortcutsModal />
      <Suspense fallback={null}>
        {connectionModalOpen && <ConnectionModal />}
        {importExportTarget && <ImportExportModal />}
      </Suspense>
      <DangerConfirmDialog />
      <CloseTabDialog />
      <ToastContainer />
    </>
  );
}

export default App;
