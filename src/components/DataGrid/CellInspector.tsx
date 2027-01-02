import {
  Braces,
  Check,
  ChevronLeft,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  Code2,
  Copy,
  ListTree,
  Loader2,
  Maximize2,
  PanelRightClose,
  Save,
  WrapText,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type CellInspectorPayload,
  type DbValue,
  type RowLocator,
} from "../../lib/bindings";
import { cn } from "../../lib/cn";
import {
  errorText,
  formatBytes,
  formatDbValue,
  parseBoolText,
  parseEditedCellValue,
} from "../../lib/format";
import {
  formatJson,
  isJsonContainerText,
  parseJson,
  parseJsonLossless,
  tryCompactJson,
  tryFormatJson,
  type JsonValue,
} from "../../lib/json";
import type { RowRef } from "../../stores/useChangesetStore";
import { JsonTreeView } from "../Json/JsonTreeView";
import { Badge, Button, Textarea } from "../ui/primitives";

// Keep CodeMirror out of the initial bundle (U-13): only loads when JSON Code view or modal opens.
const JsonCodeEditor = lazy(() =>
  import("../Json/JsonCodeEditor").then((m) => ({ default: m.JsonCodeEditor })),
);
const JsonEditorDialog = lazy(() =>
  import("../Json/JsonEditorDialog").then((m) => ({ default: m.JsonEditorDialog })),
);

export interface InspectedCellTarget {
  columnName: string;
  value: DbValue;
  rowIndex: number;
  /** Set when an existing row can be edited (changeset identity). */
  rowRef?: RowRef;
  /** Set when the cell belongs to a newly inserted (uncommitted) row. */
  clientRowId?: string;
  /** Set when the full value of a truncated cell can be read for this row. */
  locator?: RowLocator;
}

type InspectorViewMode = "text" | "json" | "hex";
type JsonSubMode = "code" | "tree";

interface CellInspectorProps {
  sessionId?: string;
  schema?: string | null;
  table?: string | null;
  target: InspectedCellTarget | null;
  isDark?: boolean;
  editable?: boolean;
  onSaveValue?: (newValue: DbValue) => void;
  onClose: () => void;
}

const HEX_DUMP_MAX_BYTES = 64 * 1024;

function decodeBase64Bytes(base64: string): Uint8Array | null {
  try {
    const bin = atob(base64);
    const len = Math.min(bin.length, HEX_DUMP_MAX_BYTES);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function formatHexDump(bytes: Uint8Array, totalByteLen = bytes.length): string {
  const shown = bytes.length > HEX_DUMP_MAX_BYTES ? bytes.subarray(0, HEX_DUMP_MAX_BYTES) : bytes;
  const lines: string[] = [];
  for (let offset = 0; offset < shown.length; offset += 16) {
    let hex = "";
    let ascii = "";
    for (let i = 0; i < 16; i += 1) {
      if (offset + i < shown.length) {
        const b = shown[offset + i];
        hex += `${b.toString(16).padStart(2, "0")} `;
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
      } else {
        hex += "   ";
      }
      if (i === 7) hex += " ";
    }
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hex} |${ascii}|`);
  }
  if (totalByteLen > shown.length) {
    lines.push(
      `… showing first ${formatBytes(shown.length)} of ${formatBytes(totalByteLen)}`,
    );
  }
  return lines.join("\n");
}

function detectInitialMode(value: DbValue, rawText: string, hasPrettyJson: boolean): InspectorViewMode {
  if (value.type === "bytes") return "hex";
  if (value.type === "json") return "json";
  if (hasPrettyJson) return "json";
  if (value.type === "text" && isJsonContainerText(rawText)) return "json";
  return "text";
}

export function CellInspector({
  sessionId,
  schema,
  table,
  target,
  isDark = false,
  editable = false,
  onSaveValue,
  onClose,
}: CellInspectorProps) {
  const [viewMode, setViewMode] = useState<InspectorViewMode>("text");
  const [jsonSubMode, setJsonSubMode] = useState<JsonSubMode>("code");
  const [wrapLines, setWrapLines] = useState(true);
  const [treeKey, setTreeKey] = useState(0);
  const [expandDepth, setExpandDepth] = useState(2);
  const [modalOpen, setModalOpen] = useState(false);

  const [fullPayload, setFullPayload] = useState<CellInspectorPayload | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const [textDraft, setTextDraft] = useState("");
  const [jsonDraft, setJsonDraft] = useState("");
  /**
   * Bumped together with the drafts when another cell is loaded. The JSON editors
   * are keyed by it, so their undo history / open inline edit never outlives a cell.
   */
  const [draftEpoch, setDraftEpoch] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  /** Remembers whether original text was multi-line pretty JSON, or user explicitly formatted/compacted. */
  const preferPrettyRef = useRef(false);
  /**
   * Formatted JSON when entering JSON mode: while the draft still equals it, the
   * original text is kept as is. `null` once the user asked for a layout.
   */
  const jsonBaselineRef = useRef<string | null>("");
  /** Tracks the last inspected cell identity so saving the same cell preserves viewMode. */
  const lastCellKeyRef = useRef<string | null>(null);
  const savedTextBaselineRef = useRef<string>("");
  const draftDirtyRef = useRef(false);
  const [discardedNotice, setDiscardedNotice] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  draftDirtyRef.current =
    Boolean(editable) &&
    (textDraft !== savedTextBaselineRef.current ||
      (viewMode === "json" && jsonDraft !== jsonBaselineRef.current));

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const cellKey = target
    ? `${target.rowIndex}:${target.columnName}:${target.rowRef?.rowKey ?? target.clientRowId ?? ""}`
    : null;

  const initDraftsForValue = useCallback(
    (value: DbValue, prettyFromServer?: string | null, preserveMode = false) => {
      const raw = value.type === "null" ? "" : formatDbValue(value);
      const isPretty = raw.includes("\n");
      preferPrettyRef.current = isPretty;
      const formatted =
        prettyFromServer ??
        (value.type === "json" || (value.type === "text" && isJsonContainerText(raw))
          ? tryFormatJson(raw)
          : raw);
      setTextDraft(raw);
      savedTextBaselineRef.current = raw;
      setJsonDraft(formatted);
      jsonBaselineRef.current = formatted;
      setSaveError(null);
      if (!preserveMode) {
        setDraftEpoch((n) => n + 1);
        setViewMode(detectInitialMode(value, raw, Boolean(prettyFromServer)));
      } else if (value.type === "null") {
        setViewMode("text");
      } else if (value.type === "bytes") {
        setViewMode("hex");
      }
    },
    [],
  );

  useEffect(() => {
    setModalOpen(false);
    setSaveError(null);
    if (!target) {
      lastCellKeyRef.current = null;
      setFullPayload(null);
      setFullError(null);
      setLoadingFull(false);
      setTextDraft("");
      setJsonDraft("");
      return;
    }

    const sameCell = lastCellKeyRef.current === cellKey;
    const prevKey = lastCellKeyRef.current;
    if (!sameCell && prevKey && draftDirtyRef.current) {
      setDiscardedNotice(
        "Switched cells while previous inspector edits were not applied. Click Apply in Cell Inspector before switching cells to save edits.",
      );
    } else if (!sameCell) {
      setDiscardedNotice(null);
    }
    lastCellKeyRef.current = cellKey;
    initDraftsForValue(target.value, null, sameCell);
    setFullError(null);
    setFullPayload(null);

    const canFetchFull =
      target.value.type === "truncated" &&
      Boolean(sessionId) &&
      Boolean(table) &&
      Boolean(target.locator) &&
      (Object.keys(target.locator!.matchValues).length > 0 || Boolean(target.locator!.rowLocator));

    if (!canFetchFull || !sessionId || !table || !target.locator) {
      setLoadingFull(false);
      return;
    }

    let cancelled = false;
    setLoadingFull(true);
    api
      .fetchFullCell(sessionId, schema ?? null, table, target.columnName, target.locator)
      .then((payload) => {
        if (cancelled) return;
        setFullPayload(payload);
        initDraftsForValue(payload.value, payload.prettyJson, false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setFullPayload(null);
        // The backend refuses unless exactly one row matches: say why the preview stays.
        setFullError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingFull(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, cellKey, sessionId, schema, table, initDraftsForValue]);

  const activeValue = fullPayload?.value ?? target?.value ?? null;
  /** Only the start of a large value is known: it must not be parsed or dumped as the real one. */
  const isPreview = activeValue?.type === "truncated";
  const canEditValue =
    Boolean(editable && onSaveValue && activeValue) &&
    !loadingFull &&
    activeValue?.type !== "bytes" &&
    activeValue?.type !== "truncated";

  const jsonParse = useMemo(() => {
    if (viewMode !== "json") return null;
    if (!jsonDraft.trim()) return { ok: false as const, error: "Empty value" };
    return jsonSubMode === "tree" ? parseJsonLossless(jsonDraft) : parseJson(jsonDraft);
  }, [viewMode, jsonSubMode, jsonDraft]);

  const hexDump = useMemo(() => {
    if (viewMode !== "hex" || !activeValue) return "";
    if (fullPayload?.hexDump) return fullPayload.hexDump;
    if (activeValue.type === "null") return "NULL (0 B)";
    if (activeValue.type === "bytes") {
      const decoded = decodeBase64Bytes(activeValue.value.base64);
      if (decoded) return formatHexDump(decoded, activeValue.value.byte_len);
      return `Base64 (${formatBytes(activeValue.value.byte_len)}):\n${activeValue.value.base64}`;
    }
    const bytes = new TextEncoder().encode(textDraft);
    if (bytes.length === 0) return "(empty · 0 B)";
    return formatHexDump(bytes);
  }, [viewMode, activeValue, fullPayload, textDraft]);

  /** Lays JSON text out like the stored value; anything that is not JSON stays as typed. */
  const layoutForStorage = (json: string) =>
    preferPrettyRef.current ? tryFormatJson(json) : tryCompactJson(json);

  const switchViewMode = (next: InspectorViewMode) => {
    if (next === viewMode) return;
    setSaveError(null);
    if (viewMode === "json") {
      // Sync edits made in JSON view back to textDraft only if user actually edited jsonDraft.
      if (jsonDraft !== jsonBaselineRef.current) {
        setTextDraft(layoutForStorage(jsonDraft));
      }
    }
    if (next === "json") {
      const formatted = tryFormatJson(textDraft);
      setJsonDraft(formatted);
      jsonBaselineRef.current = formatted;
    }
    setViewMode(next);
  };

  const handleFormatJson = (pretty: boolean) => {
    const parsed = parseJson(jsonDraft);
    if (!parsed.ok) {
      setSaveError(`Cannot format invalid JSON: ${parsed.error}`);
      return;
    }
    setSaveError(null);
    preferPrettyRef.current = pretty;
    jsonBaselineRef.current = null;
    setJsonDraft(pretty ? tryFormatJson(jsonDraft) : tryCompactJson(jsonDraft));
  };

  const handleTreeChange = useCallback((nextVal: JsonValue) => {
    setSaveError(null);
    setJsonDraft(formatJson(nextVal));
  }, []);

  const handleApply = () => {
    if (!canEditValue || !onSaveValue || !activeValue) return;
    setSaveError(null);

    const jsonEdited = viewMode === "json" && jsonDraft !== jsonBaselineRef.current;
    const rawToSave = jsonEdited ? layoutForStorage(jsonDraft) : textDraft;

    if (activeValue.type === "json") {
      const parsed = parseJson(jsonEdited ? jsonDraft : textDraft);
      if (!parsed.ok) {
        setSaveError(
          `Invalid JSON${parsed.line ? ` (line ${parsed.line}, col ${parsed.col})` : ""}: ${parsed.error}`,
        );
        return;
      }
    }
    if (activeValue.type === "bool") {
      const value = parseBoolText(rawToSave);
      if (value === null) setSaveError("Enter true or false for a boolean column.");
      else onSaveValue({ type: "bool", value });
      return;
    }

    onSaveValue(parseEditedCellValue(rawToSave, activeValue, true));
    savedTextBaselineRef.current = rawToSave;
    jsonBaselineRef.current = jsonDraft;
    setDiscardedNotice(null);
  };

  const handleSaveFromModal = (_value: JsonValue, text: string) => {
    if (!canEditValue || !onSaveValue || !activeValue) return;
    const pretty = tryFormatJson(text);
    setJsonDraft(pretty);
    const rawToSave = layoutForStorage(text);
    setTextDraft(rawToSave);
    jsonBaselineRef.current = pretty;
    onSaveValue(parseEditedCellValue(rawToSave, activeValue, true));
    setModalOpen(false);
  };

  const handleCopy = async () => {
    const content =
      viewMode === "hex"
        ? hexDump
        : viewMode === "json"
          ? jsonDraft
          : textDraft;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setSaveError("Could not copy to the clipboard");
    }
  };

  const expandTreeAll = (depth: number) => {
    setExpandDepth(depth);
    setTreeKey((k) => k + 1);
  };

  const byteSize = useMemo(() => {
    if (!activeValue) return null;
    if (fullPayload?.byteLen != null) return fullPayload.byteLen;
    if (activeValue.type === "bytes") return activeValue.value.byte_len;
    if (activeValue.type === "truncated") return activeValue.value.total_bytes;
    if (activeValue.type === "null") return null;
    const text = viewMode === "json" ? jsonDraft : textDraft;
    return new TextEncoder().encode(text).length;
  }, [activeValue, fullPayload, viewMode, jsonDraft, textDraft]);

  if (!target || !activeValue) {
    return (
      <div className="flex h-full flex-col border-l border-border bg-background">
        <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2">
          <div className="text-xs font-semibold text-foreground">Cell Inspector</div>
          <button
            type="button"
            onClick={onClose}
            title="Hide Cell Inspector"
            aria-label="Hide Cell Inspector"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-4 text-center text-xs text-muted">
          <span>Select a cell in the grid to inspect its value.</span>
          <span className="text-[11px] opacity-80">
            Supports Text, syntax-highlighted JSON / Tree, and Hex dump views.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col border-l border-border bg-background">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-foreground" title={target.columnName}>
            {target.columnName}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
            <Badge>{activeValue.type}</Badge>
            <span>Row {target.rowIndex + 1}</span>
            {byteSize != null && <span>· {formatBytes(byteSize)}</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Hide Cell Inspector"
          aria-label="Hide Cell Inspector"
          className="shrink-0 rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
        >
          <PanelRightClose className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Mode Switcher & Primary Actions */}
      {discardedNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] text-amber-700 dark:text-amber-300"
        >
          <span>{discardedNotice}</span>
          <button
            type="button"
            onClick={() => setDiscardedNotice(null)}
            className="shrink-0 font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border px-2.5 py-1.5">
        <div className="flex gap-1" role="tablist" aria-label="Cell view format">
          {(["text", "json", "hex"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={viewMode === mode}
              disabled={isPreview && mode !== "text"}
              title={isPreview && mode !== "text" ? "Needs the full cell value" : undefined}
              onClick={() => switchViewMode(mode)}
              className={cn(
                "rounded px-2 py-0.5 text-[11px] font-medium uppercase transition-colors",
                viewMode === mode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted hover:text-foreground",
                "disabled:pointer-events-none disabled:opacity-50",
              )}
            >
              {mode}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={() => void handleCopy()} title="Copy value">
            {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          </Button>
          {editable && onSaveValue && (
            <>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setSaveError(null);
                  onSaveValue({ type: "null" });
                }}
                title="Set cell to NULL"
              >
                NULL
              </Button>
              <Button
                variant="primary"
                size="xs"
                disabled={!canEditValue}
                onClick={handleApply}
                title={
                  canEditValue
                    ? "Apply edit to changeset"
                    : activeValue.type === "bytes"
                      ? "Binary values cannot be edited as text"
                      : "Wait for full value to load before editing"
                }
              >
                <Save className="h-3 w-3" />
                Apply
              </Button>
            </>
          )}
        </div>
      </div>

      {/* JSON Sub-Toolbar */}
      {viewMode === "json" && !loadingFull && (
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border bg-surface/60 px-2 py-1 text-[11px]">
          <div className="flex items-center gap-0.5 rounded border border-border bg-background p-0.5">
            <button
              type="button"
              onClick={() => setJsonSubMode("code")}
              className={cn(
                "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
                jsonSubMode === "code"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted hover:text-foreground",
              )}
            >
              <Code2 className="h-3 w-3" />
              Code
            </button>
            <button
              type="button"
              onClick={() => setJsonSubMode("tree")}
              className={cn(
                "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
                jsonSubMode === "tree"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted hover:bg-surface-muted hover:text-foreground",
              )}
            >
              <ListTree className="h-3 w-3" />
              Tree
            </button>
          </div>

          <div className="flex items-center gap-0.5">
            {jsonSubMode === "code" ? (
              <>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px]"
                  disabled={!jsonParse?.ok}
                  onClick={() => handleFormatJson(true)}
                  title="Pretty-print JSON"
                >
                  <Braces className="h-3 w-3" />
                  Format
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px]"
                  disabled={!jsonParse?.ok}
                  onClick={() => handleFormatJson(false)}
                  title="Compact to single line"
                >
                  Compact
                </Button>
                <Button
                  variant={wrapLines ? "outline" : "ghost"}
                  size="xs"
                  className="h-5 px-1.5 text-[10px]"
                  onClick={() => setWrapLines((w) => !w)}
                  title="Toggle line wrap"
                >
                  <WrapText className="h-3 w-3" />
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px]"
                  disabled={!jsonParse?.ok}
                  onClick={() => expandTreeAll(Number.POSITIVE_INFINITY)}
                  title="Expand all nodes"
                >
                  <ChevronsUpDown className="h-3 w-3" />
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-5 px-1.5 text-[10px]"
                  disabled={!jsonParse?.ok}
                  onClick={() => expandTreeAll(1)}
                  title="Collapse all nodes"
                >
                  <ChevronsDownUp className="h-3 w-3" />
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              size="xs"
              className="h-5 px-1.5 text-[10px]"
              onClick={() => setModalOpen(true)}
              title="Open full JSON editor"
            >
              <Maximize2 className="h-3 w-3" />
            </Button>
          </div>
        </div>
      )}

      {/* Alerts */}
      {isPreview && !loadingFull && (
        <div
          role="alert"
          className="border-b border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-foreground"
        >
          Showing a preview only:{" "}
          {fullError ??
            (table
              ? "this row has no key to read the full value by."
              : "large values are cut in query results. Open the table itself to read the full cell.")}
        </div>
      )}

      {viewMode === "json" && !loadingFull && jsonParse && !jsonParse.ok && (
        <div
          role="status"
          className="flex items-start gap-1.5 border-b border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning"
        >
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            Not valid JSON
            {jsonParse.line ? ` (line ${jsonParse.line}, col ${jsonParse.col})` : ""}
            {jsonParse.error ? `: ${jsonParse.error}` : ""}
          </span>
        </div>
      )}

      {saveError && (
        <div
          role="alert"
          className="flex items-start gap-1.5 border-b border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger"
        >
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{saveError}</span>
        </div>
      )}

      {/* Content Area */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {loadingFull ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading full cell value...
          </div>
        ) : viewMode === "hex" ? (
          <div className="h-full overflow-auto p-2.5">
            <pre className="whitespace-pre text-[11px] leading-relaxed text-foreground">
              {hexDump}
            </pre>
          </div>
        ) : viewMode === "json" ? (
          jsonSubMode === "tree" ? (
            jsonParse?.ok ? (
              <div className="h-full overflow-auto bg-input p-2">
                <JsonTreeView
                  key={`${draftEpoch}:${treeKey}`}
                  value={jsonParse.value}
                  editable={canEditValue}
                  onChange={handleTreeChange}
                  defaultExpandDepth={expandDepth}
                />
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted">
                <CircleAlert className="h-5 w-5 text-warning" />
                <span>This cell does not contain valid JSON to display as a tree.</span>
                <Button variant="outline" size="xs" onClick={() => setJsonSubMode("code")}>
                  <Code2 className="h-3.5 w-3.5" />
                  View in Code mode
                </Button>
              </div>
            )
          ) : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading JSON viewer...
                </div>
              }
            >
              <JsonCodeEditor
                key={draftEpoch}
                value={jsonDraft}
                onChange={(val) => {
                  setSaveError(null);
                  setJsonDraft(val);
                }}
                isDark={isDark}
                readOnly={!canEditValue}
                lint
                lineWrapping={wrapLines}
                placeholder={activeValue.type === "null" ? "NULL" : ""}
                onSave={canEditValue ? handleApply : undefined}
                className="h-full min-h-0 overflow-hidden"
              />
            </Suspense>
          )
        ) : (
          <div className="h-full p-2.5">
            <Textarea
              value={textDraft}
              readOnly={!canEditValue}
              onChange={(e) => {
                setSaveError(null);
                setTextDraft(e.target.value);
              }}
              placeholder={activeValue.type === "null" ? "NULL" : ""}
              spellCheck={false}
              className="h-full resize-none"
            />
          </div>
        )}
      </div>

      {/* Fullscreen / Modal JSON Editor */}
      {modalOpen && (
        <Suspense fallback={null}>
          <JsonEditorDialog
            title={target.columnName}
            subtitle={`Row ${target.rowIndex + 1}${table ? ` · ${table}` : ""}`}
            initialText={jsonDraft}
            readOnly={!canEditValue}
            isDark={isDark}
            initialMode={jsonSubMode === "tree" ? "tree" : "text"}
            saveLabel="Apply"
            onSave={canEditValue ? handleSaveFromModal : undefined}
            onClose={() => setModalOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * Slim docked right-edge rail with a vertically centered arrow toggle button.
 * Keeps the Cell Inspector collapsed by default without overlapping the grid's
 * vertical scrollbar or cells.
 */
export function CellInspectorEdgeToggle({
  open,
  hasTarget,
  columnName,
  onToggle,
}: {
  open: boolean;
  hasTarget: boolean;
  columnName?: string | null;
  onToggle: () => void;
}) {
  if (open) return null;
  const label = hasTarget && columnName
    ? `Open Cell Inspector (${columnName})`
    : "Open Cell Inspector";

  return (
    <div className="flex h-full w-4 shrink-0 flex-col items-center justify-center border-l border-border bg-surface/60">
      <button
        type="button"
        onClick={onToggle}
        title={label}
        aria-label={label}
        className="flex h-14 w-full items-center justify-center text-muted transition-colors hover:bg-surface-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
