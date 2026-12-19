import { Check, Copy, Loader2, Save, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type CellInspectorPayload,
  type DbValue,
  type RowLocator,
} from "../../lib/bindings";
import type { RowRef } from "../../stores/useChangesetStore";
import { formatBytes, formatDbValue } from "../../lib/format";
import { Badge, Button, Textarea } from "../ui/primitives";

export interface InspectedCellTarget {
  columnName: string;
  value: DbValue;
  rowIndex: number;
  /** Set when the row can be edited (changeset identity). */
  rowRef?: RowRef;
  /** Set when the full value of a truncated cell can be read for this row. */
  locator?: RowLocator;
}

interface CellInspectorProps {
  sessionId?: string;
  schema?: string | null;
  table?: string | null;
  target: InspectedCellTarget | null;
  editable?: boolean;
  onSaveValue?: (newValue: DbValue) => void;
  onClose: () => void;
}

export function CellInspector({
  sessionId,
  schema,
  table,
  target,
  editable = false,
  onSaveValue,
  onClose,
}: CellInspectorProps) {
  const [viewMode, setViewMode] = useState<"text" | "json" | "hex">("text");
  const [fullPayload, setFullPayload] = useState<CellInspectorPayload | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!target) {
      setFullPayload(null);
      return;
    }
    setDraft(target.value.type === "null" ? "" : formatDbValue(target.value));
    if (target.value.type === "json") setViewMode("json");
    else if (target.value.type === "bytes") setViewMode("hex");
    else setViewMode("text");

    setFullError(null);
    if (
      target.value.type === "truncated" &&
      sessionId &&
      table &&
      target.locator &&
      (Object.keys(target.locator.matchValues).length > 0 || target.locator.rowLocator)
    ) {
      setLoadingFull(true);
      api
        .fetchFullCell(sessionId, schema ?? null, table, target.columnName, target.locator)
        .then((payload) => {
          setFullPayload(payload);
          setDraft(payload.value.type === "null" ? "" : formatDbValue(payload.value));
        })
        .catch((err: unknown) => {
          setFullPayload(null);
          // The backend refuses unless exactly one row matches: say why the preview stays.
          setFullError(
            typeof err === "object" && err && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err),
          );
        })
        .finally(() => setLoadingFull(false));
    } else {
      setFullPayload(null);
    }
  }, [target, sessionId, schema, table]);

  const activeValue = fullPayload?.value ?? target?.value ?? null;
  // Only parse/pretty-print when the JSON view is shown, and once per value (not per render).
  const prettyJson = useMemo(() => {
    if (viewMode !== "json" || !activeValue) return null;
    if (fullPayload?.prettyJson) return fullPayload.prettyJson;
    if (activeValue.type !== "json" && activeValue.type !== "text") return null;
    try {
      return JSON.stringify(JSON.parse(activeValue.value), null, 2);
    } catch {
      return null;
    }
  }, [viewMode, activeValue, fullPayload]);

  if (!target || !activeValue) return null;

  const handleCopy = async () => {
    const content = viewMode === "json" && prettyJson ? prettyJson : draft;
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full flex-col border-l border-border bg-background">
      <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-foreground">{target.columnName}</div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <Badge>{activeValue.type}</Badge>
            {fullPayload && <span>{formatBytes(fullPayload.byteLen)}</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
        <div className="flex gap-1">
          {(["text", "json", "hex"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setViewMode(mode)}
              className={`rounded px-2 py-0.5 text-[11px] font-medium uppercase ${
                viewMode === mode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted"
              }`}
            >
              {mode}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={handleCopy}>
            {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          </Button>
          {editable && onSaveValue && (
            <>
              <Button
                variant="outline"
                size="xs"
                onClick={() => onSaveValue({ type: "null" })}
                title="Set cell to NULL"
              >
                NULL
              </Button>
              <Button
                variant="primary"
                size="xs"
                onClick={() =>
                  onSaveValue(
                    activeValue.type === "json"
                      ? { type: "json", value: draft }
                      : { type: "text", value: draft },
                  )
                }
              >
                <Save className="h-3 w-3" />
                Apply
              </Button>
            </>
          )}
        </div>
      </div>

      {fullError && activeValue.type === "truncated" && (
        <div
          role="alert"
          className="border-b border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-foreground"
        >
          Showing a preview only: {fullError}
        </div>
      )}

      <div className="flex-1 overflow-auto p-2.5">
        {loadingFull ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading full cell value...
          </div>
        ) : viewMode === "hex" ? (
          <pre className="whitespace-pre font-mono text-[11px] text-foreground">
            {fullPayload?.hexDump ??
              (activeValue.type === "bytes"
                ? `Base64 (${formatBytes(activeValue.value.byte_len)}):\n${activeValue.value.base64}`
                : "Not a binary value")}
          </pre>
        ) : viewMode === "json" && prettyJson ? (
          <Textarea
            value={editable ? draft : prettyJson}
            readOnly={!editable}
            onChange={(e) => setDraft(e.target.value)}
            className="h-full resize-none font-mono"
          />
        ) : (
          <Textarea
            value={draft}
            readOnly={!editable}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={activeValue.type === "null" ? "NULL" : ""}
            className="h-full resize-none font-mono"
          />
        )}
      </div>
    </div>
  );
}
