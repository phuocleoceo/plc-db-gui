import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, Suspense, useEffect, useState } from "react";
import { CommandPalette } from "./components/CommandPalette/CommandPalette";
import { AppShell } from "./components/Layout/AppShell";
import { CloseTabDialog } from "./components/Modals/CloseTabDialog";
import { DangerConfirmDialog } from "./components/Modals/DangerConfirmDialog";
import { SettingsModal } from "./components/Modals/SettingsModal";
import { ShortcutsModal } from "./components/Modals/ShortcutsModal";
import { ToastContainer } from "./components/Modals/ToastContainer";
import { Button, ModalDialog } from "./components/ui/primitives";
import { api } from "./lib/bindings";
import { useAuditStore } from "./stores/useAuditStore";
import { useChangesetStore } from "./stores/useChangesetStore";
import { useConnectionStore } from "./stores/useConnectionStore";
import { useDiagramStore } from "./stores/useDiagramStore";
import { useTransactionStore } from "./stores/useTransactionStore";
import { useUiStore } from "./stores/useUiStore";
import { useWorkspaceStore } from "./stores/useWorkspaceStore";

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
  const [quitGuard, setQuitGuard] = useState<{
    dirtyTabs: number;
    pendingChangesets: number;
    openTxSessions: string[];
  } | null>(null);
  const [quitting, setQuitting] = useState(false);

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

  // P3-06: Window close guard for dirty tabs, pending changesets, and open transactions
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let allowClose = false;
    try {
      const appWindow = getCurrentWindow();
      void appWindow
        .onCloseRequested((event) => {
          if (allowClose) return;
          const tabs = useWorkspaceStore.getState().tabs;
          const dirtyTabs = tabs.filter((t) => t.dirty).length;
          const csByTab = useChangesetStore.getState().byTab;
          const pendingChangesets = Object.values(csByTab).reduce(
            (sum, b) =>
              sum +
              b.inserts.length +
              Object.keys(b.updatesByRow).length +
              Object.keys(b.deletesByRow).length,
            0,
          );
          const txBySession = useTransactionStore.getState().bySession;
          const openTxSessions = Object.entries(txBySession)
            .filter(([, st]) => st.pending)
            .map(([sid]) => sid);

          if (dirtyTabs > 0 || pendingChangesets > 0 || openTxSessions.length > 0) {
            event.preventDefault();
            setQuitGuard({ dirtyTabs, pendingChangesets, openTxSessions });
          }
        })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {
          // Running in browser preview / non-Tauri environment
        });
    } catch {
      // Ignore in unit tests or non-Tauri browser preview
    }
    const handleForceQuit = () => {
      allowClose = true;
    };
    window.addEventListener("plc-db-gui:allow-close", handleForceQuit);
    return () => {
      unlisten?.();
      window.removeEventListener("plc-db-gui:allow-close", handleForceQuit);
    };
  }, []);

  const performQuit = async (rollbackOpenTx: boolean) => {
    setQuitting(true);
    try {
      if (rollbackOpenTx && quitGuard) {
        for (const sid of quitGuard.openTxSessions) {
          await api.rollbackTransaction(sid).catch(() => undefined);
        }
      }
      window.dispatchEvent(new Event("plc-db-gui:allow-close"));
      await getCurrentWindow().close();
    } catch {
      setQuitGuard(null);
    } finally {
      setQuitting(false);
    }
  };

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
      {quitGuard && (
        <ModalDialog
          open={true}
          onOpenChange={(open) => {
            if (!open && !quitting) setQuitGuard(null);
          }}
          title="Unsaved work or open transactions"
          description="You have unsaved changes or active database transactions before closing."
          className="max-w-md"
        >
          <div className="space-y-3 text-xs">
            <ul className="list-disc space-y-1 pl-4 text-foreground">
              {quitGuard.openTxSessions.length > 0 && (
                <li className="font-semibold text-amber-600 dark:text-amber-300">
                  {quitGuard.openTxSessions.length} session(s) have uncommitted open transactions
                </li>
              )}
              {quitGuard.pendingChangesets > 0 && (
                <li>{quitGuard.pendingChangesets} pending grid row change(s) not saved</li>
              )}
              {quitGuard.dirtyTabs > 0 && (
                <li>{quitGuard.dirtyTabs} tab(s) with unsaved edits</li>
              )}
            </ul>
            <div className="flex justify-end gap-2 border-t border-border pt-2">
              <Button variant="outline" disabled={quitting} onClick={() => setQuitGuard(null)}>
                Review
              </Button>
              {quitGuard.openTxSessions.length > 0 ? (
                <Button
                  variant="danger"
                  disabled={quitting}
                  onClick={() => void performQuit(true)}
                >
                  Rollback & Quit
                </Button>
              ) : (
                <Button
                  variant="danger"
                  disabled={quitting}
                  onClick={() => void performQuit(false)}
                >
                  Discard & Quit
                </Button>
              )}
            </div>
          </div>
        </ModalDialog>
      )}
    </>
  );
}

export default App;
