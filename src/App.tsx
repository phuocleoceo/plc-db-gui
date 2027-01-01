import { lazy, Suspense, useEffect, useState } from "react";
import { CommandPalette } from "./components/CommandPalette/CommandPalette";
import { AppShell } from "./components/Layout/AppShell";
import { CloseTabDialog } from "./components/Modals/CloseTabDialog";
import { DangerConfirmDialog } from "./components/Modals/DangerConfirmDialog";
import { SettingsModal } from "./components/Modals/SettingsModal";
import { ShortcutsModal } from "./components/Modals/ShortcutsModal";
import { ToastContainer } from "./components/Modals/ToastContainer";
import { useAuditStore } from "./stores/useAuditStore";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useDiagramStore } from "./stores/useDiagramStore";
import { useUiStore } from "./stores/useUiStore";

// U-13: Lazy-load heavy modal chunks so cold start stays < 800ms & initial chunk < 400KB gzip
const ConnectionModal = lazy(() =>
  import("./views/ConnectionModal").then((m) => ({ default: m.ConnectionModal })),
);
const ImportExportModal = lazy(() =>
  import("./views/ImportExportModal").then((m) => ({ default: m.ImportExportModal })),
);
const CreateTableModal = lazy(() =>
  import("./views/CreateTableModal").then((m) => ({ default: m.CreateTableModal })),
);
const SchemaDumpModal = lazy(() =>
  import("./views/SchemaDumpModal").then((m) => ({ default: m.SchemaDumpModal })),
);
const SchemaCompareModal = lazy(() =>
  import("./views/SchemaCompareModal").then((m) => ({ default: m.SchemaCompareModal })),
);
const GlobalSearchModal = lazy(() =>
  import("./components/Modals/GlobalSearchModal").then((m) => ({
    default: m.GlobalSearchModal,
  })),
);
const DataCompareModal = lazy(() =>
  import("./views/DataCompareModal").then((m) => ({ default: m.DataCompareModal })),
);
const MockDataModal = lazy(() =>
  import("./views/MockDataModal").then((m) => ({ default: m.MockDataModal })),
);
const ObjectDesignerModal = lazy(() =>
  import("./views/ObjectDesignerModal").then((m) => ({ default: m.ObjectDesignerModal })),
);
const BackupRestoreModal = lazy(() =>
  import("./views/BackupRestoreModal").then((m) => ({ default: m.BackupRestoreModal })),
);
const AuditLogModal = lazy(() =>
  import("./components/Modals/AuditLogModal").then((m) => ({ default: m.AuditLogModal })),
);

export function App() {
  const theme = useUiStore((s) => s.theme);
  const connectionModalOpen = useUiStore((s) => s.connectionModalOpen);
  const importExportTarget = useUiStore((s) => s.importExportTarget);
  const createTableTarget = useUiStore((s) => s.createTableTarget);
  const schemaDumpTarget = useUiStore((s) => s.schemaDumpTarget);
  const schemaCompareOpen = useUiStore((s) => s.schemaCompareOpen);
  const globalSearchOpen = useUiStore((s) => s.globalSearchOpen);
  const dataCompareOpen = useUiStore((s) => s.dataCompareOpen);
  const mockDataTarget = useUiStore((s) => s.mockDataTarget);
  const objectDesignerTarget = useUiStore((s) => s.objectDesignerTarget);
  const backupRestoreTarget = useUiStore((s) => s.backupRestoreTarget);
  const auditLogOpen = useUiStore((s) => s.auditLogOpen);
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
    void useAuditStore.getState().loadFromStore();
    void useDiagramStore.getState().loadSavedDiagrams();
  }, [loadConnections]);

  return (
    <>
      <AppShell isDark={isDark} />
      <CommandPalette />
      <ShortcutsModal />
      <SettingsModal />
      <Suspense fallback={null}>
        {connectionModalOpen && <ConnectionModal />}
        {importExportTarget && <ImportExportModal />}
        {createTableTarget && <CreateTableModal />}
        {schemaDumpTarget && <SchemaDumpModal />}
        {schemaCompareOpen && <SchemaCompareModal />}
        {globalSearchOpen && <GlobalSearchModal />}
        {dataCompareOpen && <DataCompareModal />}
        {mockDataTarget && <MockDataModal />}
        {objectDesignerTarget && <ObjectDesignerModal />}
        {backupRestoreTarget && <BackupRestoreModal />}
        {auditLogOpen && <AuditLogModal />}
      </Suspense>
      <DangerConfirmDialog />
      <CloseTabDialog />
      <ToastContainer />
    </>
  );
}

export default App;
