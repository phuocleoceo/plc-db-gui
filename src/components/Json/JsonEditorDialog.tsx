import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  AlertTriangle,
  Braces,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  Copy,
  ListTree,
  Loader2,
  Maximize2,
  Minimize2,
  Redo2,
  TextQuote,
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import {
  compactJson,
  formatJson,
  parseJson,
  parseJsonLossless,
  tryCompactJson,
  tryFormatJson,
  type JsonValue,
} from "../../lib/json";
import { Badge, Button } from "../ui/primitives";
import { JsonCodeEditor, type JsonCodeEditorHandle } from "./JsonCodeEditor";
import { JsonTreeView } from "./JsonTreeView";

export type JsonEditorMode = "tree" | "text";

export interface JsonEditorDialogProps {
  title: string;
  /** Short context shown under the title (e.g. `db.collection`). */
  subtitle?: string;
  initialText: string;
  readOnly?: boolean;
  isDark: boolean;
  initialMode?: JsonEditorMode;
  saveLabel?: string;
  /**
   * Gets the edited JSON as plain JS values and as text (`text` keeps numbers that
   * JS would round). Throw (or reject) to keep the dialog open and show the error.
   */
  onSave?: (value: JsonValue, text: string) => Promise<void> | void;
  onClose: () => void;
}

const HISTORY_LIMIT = 100;

/**
 * Modal JSON editor with a Tree mode (collapsible, inline edits, add/delete
 * nodes, undo/redo) and a Text mode (CodeMirror: highlighting, folding, lint,
 * search). Mount it when it should open; it asks before discarding edits.
 */
export function JsonEditorDialog({
  title,
  subtitle,
  initialText,
  readOnly = false,
  isDark,
  initialMode,
  saveLabel = "Save",
  onSave,
  onClose,
}: JsonEditorDialogProps) {
  const initial = useMemo(() => {
    const parsed = parseJsonLossless(initialText);
    return parsed.ok
      ? { value: parsed.value, text: tryFormatJson(initialText), valid: true }
      : { value: {} as JsonValue, text: initialText, valid: false };
  }, [initialText]);

  const [mode, setMode] = useState<JsonEditorMode>(
    initial.valid ? (initialMode ?? "tree") : "text",
  );
  const [text, setText] = useState(initial.text);
  const [tree, setTree] = useState<{ past: JsonValue[]; present: JsonValue; future: JsonValue[] }>({
    past: [],
    present: initial.value,
    future: [],
  });
  const [treeKey, setTreeKey] = useState(0);
  const [expandDepth, setExpandDepth] = useState(2);
  const [fullScreen, setFullScreen] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [copied, setCopied] = useState(false);
  const editorRef = useRef<JsonCodeEditorHandle>(null);

  const textParse = useMemo(() => (mode === "text" ? parseJsonLossless(text) : null), [mode, text]);

  const setTreeValue = useCallback((next: JsonValue) => {
    setTree((h) => ({
      past: [...h.past, h.present].slice(-HISTORY_LIMIT),
      present: next,
      future: [],
    }));
  }, []);
  const undo = useCallback(
    () =>
      setTree((h) =>
        h.past.length
          ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] }
          : h,
      ),
    [],
  );
  const redo = useCallback(
    () =>
      setTree((h) =>
        h.future.length
          ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) }
          : h,
      ),
    [],
  );

  /** The current value, or `null` when Text mode holds invalid JSON. */
  const currentValue = (): JsonValue | null => {
    if (mode === "tree") return tree.present;
    return textParse?.ok ? textParse.value : null;
  };

  const isDirty = () => {
    if (readOnly) return false;
    if (mode === "text" && text === initial.text) return false;
    const cur = currentValue();
    if (cur === null) return true;
    return !initial.valid || compactJson(cur) !== compactJson(initial.value);
  };

  const switchMode = (next: JsonEditorMode) => {
    if (next === mode) return;
    setError(null);
    if (next === "text") {
      setText(formatJson(tree.present));
      setMode("text");
      return;
    }
    const parsed = parseJsonLossless(text);
    if (!parsed.ok) {
      setError(`Fix the JSON before switching to Tree mode: ${parsed.error}`);
      if (parsed.line) editorRef.current?.goTo(parsed.line, parsed.col);
      return;
    }
    if (compactJson(parsed.value) !== compactJson(tree.present)) setTreeValue(parsed.value);
    setMode("tree");
  };

  const requestClose = () => {
    if (saving) return;
    if (isDirty()) setConfirmDiscard(true);
    else onClose();
  };

  const handleSave = async () => {
    if (readOnly || !onSave || saving) return;
    const value = currentValue();
    if (value === null) {
      const p = textParse && !textParse.ok ? textParse : null;
      setError(`Invalid JSON${p?.line ? ` (line ${p.line}, col ${p.col})` : ""}: ${p?.error ?? ""}`);
      if (p?.line) editorRef.current?.goTo(p.line, p.col);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const savedText = mode === "tree" ? formatJson(value) : text;
      await onSave(JSON.parse(savedText) as JsonValue, savedText);
    } catch (err) {
      setError(typeof err === "object" && err && "message" in err ? String(err.message) : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    const content = mode === "tree" ? formatJson(tree.present) : text;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      setError("Could not copy to the clipboard");
    }
  };

  const reformat = (pretty: boolean) => {
    const parsed = parseJson(text);
    if (!parsed.ok) {
      setError(`Cannot format invalid JSON: ${parsed.error}`);
      return;
    }
    setError(null);
    setText(pretty ? tryFormatJson(text) : tryCompactJson(text));
  };

  const expandAll = (depth: number) => {
    setExpandDepth(depth);
    setTreeKey((k) => k + 1);
  };

  // Tree-mode undo/redo shortcuts (Text mode uses CodeMirror's own history).
  useEffect(() => {
    if (mode !== "tree" || readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, .cm-editor")) return;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, readOnly, undo, redo]);

  const status =
    mode === "text" && textParse && !textParse.ok ? (
      <button
        type="button"
        className="flex min-w-0 items-center gap-1 truncate text-danger hover:underline"
        onClick={() => textParse.line && editorRef.current?.goTo(textParse.line, textParse.col)}
        title={textParse.error}
      >
        <CircleAlert className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">
          Invalid JSON{textParse.line ? ` at line ${textParse.line}, col ${textParse.col}` : ""}
        </span>
      </button>
    ) : (
      <span className="flex items-center gap-1 text-success">
        <Check className="h-3.5 w-3.5" /> Valid JSON
      </span>
    );

  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && requestClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            const target = e.target as HTMLElement | null;
            // Esc inside an inline tree input / the code editor (search panel) stays local.
            if (target?.closest("[data-json-inline-input], .cm-editor")) {
              e.preventDefault();
              return;
            }
            e.preventDefault();
            if (confirmDiscard) setConfirmDiscard(false);
            else requestClose();
          }}
          onPointerDownOutside={(e) => {
            e.preventDefault();
            requestClose();
          }}
          className={cn(
            "fixed z-50 flex flex-col border border-border bg-surface shadow-2xl outline-none",
            fullScreen
              ? "inset-0"
              : "left-1/2 top-1/2 h-[88vh] w-[min(1100px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl",
          )}
        >
          {/* Header */}
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
            <Braces className="h-4 w-4 text-primary" />
            <div className="min-w-0">
              <DialogPrimitive.Title className="truncate text-sm font-semibold text-foreground">
                {title}
              </DialogPrimitive.Title>
              {subtitle && <div className="truncate text-[11px] text-muted">{subtitle}</div>}
            </div>
            {readOnly && <Badge variant="readonly">Read-only</Badge>}
            <div className="flex-1" />

            <div className="flex rounded-md border border-border p-0.5 text-[11px]">
              {(["tree", "text"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => switchMode(m)}
                  className={cn(
                    "flex items-center gap-1 rounded px-2 py-0.5 font-medium",
                    mode === m ? "bg-primary text-primary-foreground" : "text-muted hover:bg-surface-muted",
                  )}
                >
                  {m === "tree" ? <ListTree className="h-3.5 w-3.5" /> : <TextQuote className="h-3.5 w-3.5" />}
                  {m === "tree" ? "Tree" : "Text"}
                </button>
              ))}
            </div>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setFullScreen((f) => !f)}
              title={fullScreen ? "Exit full screen" : "Full screen"}
            >
              {fullScreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </Button>
            <Button variant="ghost" size="xs" onClick={requestClose} title="Close" aria-label="Close">
              <X className="h-4 w-4" />
            </Button>
          </div>

          {/* Toolbar */}
          <div className="flex items-center gap-1 border-b border-border bg-background/60 px-3 py-1 text-[11px]">
            {mode === "tree" ? (
              <>
                <Button variant="ghost" size="xs" onClick={() => expandAll(Number.POSITIVE_INFINITY)} title="Expand all">
                  <ChevronsUpDown className="h-3.5 w-3.5" /> Expand all
                </Button>
                <Button variant="ghost" size="xs" onClick={() => expandAll(1)} title="Collapse all">
                  <ChevronsDownUp className="h-3.5 w-3.5" /> Collapse all
                </Button>
                {!readOnly && (
                  <>
                    <span className="mx-1 h-4 w-px bg-border" />
                    <Button variant="ghost" size="xs" onClick={undo} disabled={!tree.past.length} title="Undo (Mod+Z)">
                      <Undo2 className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="xs" onClick={redo} disabled={!tree.future.length} title="Redo (Mod+Shift+Z)">
                      <Redo2 className="h-3.5 w-3.5" />
                    </Button>
                    <span className="ml-2 text-muted">
                      Double-click a key or value to edit · hover a row to add or delete
                    </span>
                  </>
                )}
              </>
            ) : (
              <>
                {!readOnly && (
                  <>
                    <Button variant="ghost" size="xs" onClick={() => reformat(true)} title="Pretty-print">
                      <Braces className="h-3.5 w-3.5" /> Format
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => reformat(false)} title="Single line">
                      Compact
                    </Button>
                  </>
                )}
                <Button
                  variant={wrap ? "outline" : "ghost"}
                  size="xs"
                  onClick={() => setWrap((w) => !w)}
                  title="Toggle line wrap"
                >
                  <WrapText className="h-3.5 w-3.5" /> Wrap
                </Button>
                <span className="ml-2 text-muted">Mod+F search · Mod+S save · fold with the gutter</span>
              </>
            )}
          </div>

          {/* Body */}
          <div className="relative min-h-0 flex-1">
            {mode === "tree" ? (
              <div className="h-full overflow-auto bg-input px-2 py-2">
                <JsonTreeView
                  key={treeKey}
                  value={tree.present}
                  editable={!readOnly}
                  onChange={setTreeValue}
                  defaultExpandDepth={expandDepth}
                />
              </div>
            ) : (
              <JsonCodeEditor
                editorRef={editorRef}
                value={text}
                onChange={setText}
                isDark={isDark}
                readOnly={readOnly}
                lineWrapping={wrap}
                autoFocus
                onSave={() => void handleSave()}
              />
            )}

            {confirmDiscard && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/30">
                <div className="w-[360px] rounded-lg border border-border bg-surface p-4 shadow-xl">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <AlertTriangle className="h-4 w-4 text-warning" /> Discard changes?
                  </div>
                  <p className="mt-1.5 text-xs text-muted">Your unsaved edits to this JSON will be lost.</p>
                  <div className="mt-3 flex justify-end gap-2">
                    <Button variant="ghost" size="xs" onClick={() => setConfirmDiscard(false)} autoFocus>
                      Keep editing
                    </Button>
                    <Button variant="danger" size="xs" onClick={onClose}>
                      Discard
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="flex items-start gap-2 border-t border-danger/40 bg-danger/10 px-4 py-1.5 text-xs text-danger">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center gap-2 border-t border-border px-4 py-2 text-xs">
            {mode === "text" ? status : <span className="text-muted">Tree view</span>}
            <div className="flex-1" />
            <Button variant="ghost" size="xs" onClick={() => void handleCopy()}>
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} Copy
            </Button>
            <Button variant="outline" size="xs" onClick={requestClose} disabled={saving}>
              {readOnly ? "Close" : "Cancel"}
            </Button>
            {!readOnly && onSave && (
              <Button variant="primary" size="xs" onClick={() => void handleSave()} disabled={saving}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {saveLabel}
              </Button>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
