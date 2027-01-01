import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Download, Search, ShieldCheck, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../../lib/bindings";
import { errorText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useAuditStore } from "../../stores/useAuditStore";
import { useUiStore } from "../../stores/useUiStore";
import { Badge, Button, Input, ModalDialog, Select } from "../ui/primitives";

export function AuditLogModal() {
  const t = useT();
  const open = useUiStore((s) => s.auditLogOpen);
  const setOpen = useUiStore((s) => s.setAuditLogOpen);
  const pushToast = useUiStore((s) => s.pushToast);

  const entries = useAuditStore((s) => s.entries);
  const clear = useAuditStore((s) => s.clear);

  const [search, setSearch] = useState("");
  const [envFilter, setEnvFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (envFilter !== "all" && e.environment !== envFilter) return false;
      if (statusFilter !== "all" && e.status !== statusFilter) return false;
      if (!q) return true;
      return (
        e.summary.toLowerCase().includes(q) ||
        e.action.toLowerCase().includes(q) ||
        e.connectionName.toLowerCase().includes(q) ||
        e.sqlPreview.toLowerCase().includes(q)
      );
    });
  }, [entries, search, envFilter, statusFilter]);

  const handleExport = async (format: "json" | "csv") => {
    const chosen = await saveDialog({
      defaultPath: `audit_log_${new Date().toISOString().slice(0, 10)}.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (!chosen) return;
    try {
      const content =
        format === "json"
          ? JSON.stringify(filtered, null, 2)
          : [
              "timestamp,environment,connection,action,status,summary,sqlPreview",
              ...filtered.map((e) =>
                [
                  e.timestamp,
                  e.environment,
                  e.connectionName,
                  e.action,
                  e.status,
                  e.summary,
                  e.sqlPreview.replace(/\s+/g, " "),
                ]
                  .map((v) => `"${String(v).replaceAll('"', '""')}"`)
                  .join(","),
              ),
            ].join("\n");
      await api.writeExportFile(chosen, content, false);
      pushToast({ kind: "success", title: `Exported ${filtered.length} audit entries`, detail: chosen });
    } catch (err) {
      pushToast({ kind: "error", title: "Audit export failed", detail: errorText(err) });
    }
  };

  if (!open) return null;

  return (
    <ModalDialog
      open={open}
      onOpenChange={setOpen}
      title={t("audit.title")}
      description={t("audit.description")}
      className="max-w-4xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-60">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by action, connection, SQL..."
                className="h-7 pl-7 text-xs"
              />
            </div>
            <Select
              size="xs"
              className="w-28"
              value={envFilter}
              onValueChange={setEnvFilter}
              options={[
                { value: "all", label: "All Envs" },
                { value: "prod", label: "PROD" },
                { value: "staging", label: "STAGING" },
                { value: "dev", label: "DEV" },
              ]}
            />
            <Select
              size="xs"
              className="w-28"
              value={statusFilter}
              onValueChange={setStatusFilter}
              options={[
                { value: "all", label: "All Status" },
                { value: "success", label: "Success" },
                { value: "error", label: "Error" },
              ]}
            />
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={filtered.length === 0}
              onClick={() => void handleExport("csv")}
            >
              <Download className="h-3 w-3" /> CSV
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={filtered.length === 0}
              onClick={() => void handleExport("json")}
            >
              <Download className="h-3 w-3" /> JSON
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={entries.length === 0}
              onClick={() => {
                clear();
                pushToast({ kind: "info", title: "Cleared local audit log" });
              }}
            >
              <Trash2 className="h-3 w-3 text-danger" /> {t("audit.clear")}
            </Button>
          </div>
        </div>

        <div className="max-h-[55vh] overflow-auto rounded-md border border-border">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-12 text-muted">
              <ShieldCheck className="h-7 w-7 opacity-50" />
              <span>{t("audit.empty")}</span>
            </div>
          ) : (
            <table className="w-full border-collapse text-[11px]">
              <thead className="sticky top-0 bg-surface text-left text-muted">
                <tr className="border-b border-border">
                  <th className="px-2.5 py-1.5">Time</th>
                  <th className="px-2.5 py-1.5">Connection</th>
                  <th className="px-2.5 py-1.5">Action</th>
                  <th className="px-2.5 py-1.5">Summary / SQL</th>
                  <th className="px-2.5 py-1.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {filtered.map((entry) => (
                  <tr key={entry.id} className="hover:bg-surface-muted/40">
                    <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[10px] text-muted">
                      {new Date(entry.timestamp).toLocaleString()}
                    </td>
                    <td className="px-2.5 py-1.5">
                      <div className="font-medium text-foreground">{entry.connectionName}</div>
                      <div className="flex items-center gap-1 text-[10px] text-muted">
                        <Badge
                          variant={
                            entry.environment === "prod"
                              ? "prod"
                              : entry.environment === "staging"
                                ? "staging"
                                : "dev"
                          }
                          className="text-[9px]"
                        >
                          {entry.environment}
                        </Badge>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[10px] text-primary">
                      {entry.action}
                    </td>
                    <td className="max-w-md px-2.5 py-1.5">
                      <div className="text-foreground">{entry.summary}</div>
                      {entry.sqlPreview && (
                        <pre className="mt-0.5 line-clamp-2 font-mono text-[10px] text-muted whitespace-pre-wrap break-all">
                          {entry.sqlPreview}
                        </pre>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-1.5">
                      <Badge variant={entry.status === "success" ? "success" : "danger"}>
                        {entry.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
