import { autocompletion, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  MSSQL,
  PLSQL,
  MySQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql as sqlLang,
} from "@codemirror/lang-sql";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit } from "@codemirror/language";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { memo, useEffect, useImperativeHandle, useRef } from "react";
import type { DatabaseEngine, SchemaCache } from "../../lib/bindings";
import { useUiStore } from "../../stores/useUiStore";
import {
  buildSchemaCompletionSource,
  compileCompletionIndex,
  type PrecomputedCompletions,
} from "./sqlCompletion";
import { buildSqlHoverExtension } from "./sqlHover";

export interface SqlErrorDiagnostic {
  line: number;
  col?: number | null;
  message: string;
}

export interface SqlEditorHandle {
  getSelectionInfo: () => {
    fullText: string;
    selectedText: string;
    hasSelection: boolean;
    selectionFrom: number;
    selectionTo: number;
    cursorOffset: number;
  };
  flashRange: (from: number, to: number) => void;
  focus: () => void;
  goToLine: (line: number, col?: number) => void;
  insertText: (text: string) => void;
  appendText: (text: string) => void;
}

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  engine: DatabaseEngine;
  schemaCache: SchemaCache | null;
  isDark: boolean;
  fontSize?: number;
  accentColor?: string | null;
  errors?: SqlErrorDiagnostic[];
  /** Mod-Enter: runs selection or statement at cursor (U-04). */
  onRunCurrent?: () => void;
  /** Shift-Mod-Enter: runs entire script (U-04). */
  onRunAll?: () => void;
  onCancel?: () => void;
  onSave?: () => void;
  editorRef?: React.RefObject<SqlEditorHandle | null>;
}

// U-04: Transient 300ms flash decoration showing exact range executed
const setFlashRangeEffect = StateEffect.define<{ from: number; to: number } | null>();

const flashRangeField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const eff of tr.effects) {
      if (eff.is(setFlashRangeEffect)) {
        if (!eff.value || eff.value.from >= eff.value.to) {
          next = Decoration.none;
        } else {
          const from = Math.max(0, Math.min(eff.value.from, tr.state.doc.length));
          const to = Math.max(from, Math.min(eff.value.to, tr.state.doc.length));
          next =
            from < to
              ? Decoration.set([
                  Decoration.mark({ class: "cm-exec-flash" }).range(from, to),
                ])
              : Decoration.none;
        }
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function dialectForEngine(engine: DatabaseEngine) {
  switch (engine) {
    case "postgres":
      return PostgreSQL;
    case "mySql":
      return MySQL;
    case "sqlite":
      return SQLite;
    case "mssql":
      return MSSQL;
    case "oracle":
      return PLSQL;
    default:
      return StandardSQL;
  }
}

const EMPTY_ERRORS: SqlErrorDiagnostic[] = [];

function buildIdeChromeTheme(isDark: boolean) {
  return [
    ...(isDark ? [oneDark] : []),
    EditorView.theme(
      {
        "&": {
          height: "100%",
          backgroundColor: "var(--background)",
          color: "var(--foreground)",
        },
        ".cm-gutters": {
          backgroundColor: "var(--surface)",
          color: "var(--muted)",
          borderRight: "1px solid var(--border)",
        },
        ".cm-activeLine": {
          backgroundColor: "color-mix(in srgb, var(--primary) 7%, transparent)",
        },
        ".cm-activeLineGutter": {
          backgroundColor: "color-mix(in srgb, var(--primary) 12%, transparent)",
          color: "var(--foreground)",
        },
        ".cm-selectionMatch": {
          backgroundColor: "color-mix(in srgb, var(--primary) 22%, transparent)",
          borderRadius: "2px",
        },
        ".cm-matchingBracket": {
          backgroundColor: "color-mix(in srgb, var(--primary) 28%, transparent)",
          outline: "1px solid color-mix(in srgb, var(--primary) 55%, transparent)",
        },
        ".cm-scroller": { overflow: "auto" },
        ".cm-exec-flash": {
          backgroundColor: "color-mix(in srgb, var(--primary) 28%, transparent)",
          borderRadius: "2px",
          transition: "background-color 250ms ease-out",
        },
      },
      { dark: isDark },
    ),
  ];
}

/** Memoized: only re-renders when its own props change (e.g. `value`), not on every parent render. */
export const SqlEditor = memo(function SqlEditor({
  value,
  onChange,
  engine,
  schemaCache,
  isDark,
  fontSize = 11,
  accentColor,
  errors = EMPTY_ERRORS,
  onRunCurrent,
  onRunAll,
  onCancel,
  onSave,
  editorRef,
}: SqlEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const customSnippets = useUiStore((s) => s.customSnippets);
  const editorTabSize = useUiStore((s) => s.editorTabSize);
  const editorWordWrap = useUiStore((s) => s.editorWordWrap);
  const editorShowLineNumbers = useUiStore((s) => s.editorShowLineNumbers);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const themeCompartment = useRef(new Compartment());
  const schemaCompartment = useRef(new Compartment());
  const fontCompartment = useRef(new Compartment());
  const prefsCompartment = useRef(new Compartment());
  const completionIndexRef = useRef<PrecomputedCompletions | null>(null);
  /** Inputs the current completion index was compiled for (avoids compiling twice on mount). */
  const compiledForRef = useRef<{
    cache: SchemaCache | null;
    engine: DatabaseEngine;
    snippetsCount: number;
  } | null>(null);
  /** Last text emitted through `onChange`, so echoing it back as `value` is a no-op. */
  const lastEmittedRef = useRef<string>(value);

  const callbacksRef = useRef({ onChange, onRunCurrent, onRunAll, onCancel, onSave });
  callbacksRef.current = { onChange, onRunCurrent, onRunAll, onCancel, onSave };

  useImperativeHandle(editorRef, () => ({
    getSelectionInfo: () => {
      const view = viewRef.current;
      if (!view) {
        return {
          fullText: value,
          selectedText: "",
          hasSelection: false,
          selectionFrom: 0,
          selectionTo: 0,
          cursorOffset: 0,
        };
      }
      const sel = view.state.selection.main;
      const hasSelection = sel.from !== sel.to;
      return {
        fullText: view.state.doc.toString(),
        selectedText: hasSelection ? view.state.sliceDoc(sel.from, sel.to) : "",
        hasSelection,
        selectionFrom: sel.from,
        selectionTo: sel.to,
        cursorOffset: sel.head,
      };
    },
    flashRange: (from: number, to: number) => {
      const view = viewRef.current;
      if (!view) return;
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      view.dispatch({ effects: setFlashRangeEffect.of({ from, to }) });
      flashTimerRef.current = setTimeout(() => {
        viewRef.current?.dispatch({ effects: setFlashRangeEffect.of(null) });
      }, 320);
    },
    focus: () => viewRef.current?.focus(),
    goToLine: (line: number, col = 1) => {
      const view = viewRef.current;
      if (!view) return;
      const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
      const lineInfo = view.state.doc.line(clamped);
      const pos = Math.min(lineInfo.from + Math.max(0, col - 1), lineInfo.to);
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      view.focus();
    },
    insertText: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: { anchor: sel.from + text.length },
      });
      view.focus();
    },
    appendText: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      const docLen = view.state.doc.length;
      const prefix = docLen > 0 && !view.state.doc.toString().endsWith("\n") ? "\n\n" : "";
      const insert = `${prefix}${text}`;
      view.dispatch({
        changes: { from: docLen, to: docLen, insert },
        selection: { anchor: docLen + insert.length },
        effects: EditorView.scrollIntoView(docLen + insert.length, { y: "center" }),
      });
      view.focus();
    },
  }));

  useEffect(() => {
    if (!containerRef.current) return;

    completionIndexRef.current = compileCompletionIndex(schemaCache, engine);
    compiledForRef.current = { cache: schemaCache, engine, snippetsCount: customSnippets.length };
    lastEmittedRef.current = value;

    const customKeymap = keymap.of([
      {
        // U-04: Mod-Enter runs selection or statement at cursor (safe default!)
        key: "Mod-Enter",
        run: () => {
          callbacksRef.current.onRunCurrent?.();
          return true;
        },
      },
      {
        // U-04: Shift-Mod-Enter runs the entire script
        key: "Shift-Mod-Enter",
        run: () => {
          callbacksRef.current.onRunAll?.();
          return true;
        },
      },
      {
        // U-23: Esc cancels running query when editor has focus
        key: "Escape",
        run: () => {
          if (callbacksRef.current.onCancel) {
            callbacksRef.current.onCancel();
            return true;
          }
          return false;
        },
      },
      {
        key: "Mod-s",
        run: () => {
          callbacksRef.current.onSave?.();
          return true;
        },
      },
    ]);

    const buildPrefsExt = () => [
      ...(editorShowLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
      ...(editorWordWrap ? [EditorView.lineWrapping] : []),
      EditorState.tabSize.of(editorTabSize),
      indentUnit.of(" ".repeat(editorTabSize)),
    ];

    const state = EditorState.create({
      doc: value,
      extensions: [
        prefsCompartment.current.of(buildPrefsExt()),
        foldGutter(),
        highlightActiveLine(),
        bracketMatching(),
        closeBrackets(),
        indentOnInput(),
        highlightSelectionMatches(),
        history(),
        flashRangeField,
        placeholder(
          "-- Write SQL here (Cmd/Ctrl+Enter to run selection or statement at cursor, Shift+Cmd/Ctrl+Enter to run all)...",
        ),
        sqlLang({
          dialect: dialectForEngine(engine),
          upperCaseKeywords: true,
        }),
        schemaCompartment.current.of([
          autocompletion({
            override: [buildSchemaCompletionSource(completionIndexRef.current, engine, customSnippets)],
          }),
          buildSqlHoverExtension(schemaCache, engine),
        ]),
        themeCompartment.current.of(buildIdeChromeTheme(isDark)),
        customKeymap,
        keymap.of([
          indentWithTab,
          ...closeBracketsKeymap,
          ...foldKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const text = update.state.doc.toString();
            lastEmittedRef.current = text;
            callbacksRef.current.onChange(text);
          }
        }),
        fontCompartment.current.of(
          EditorView.theme({
            "&": { fontSize: `${fontSize}px`, fontFamily: "var(--font-sans)" },
            ".cm-scroller": { fontFamily: "var(--font-sans)", lineHeight: "1.5" },
            ".cm-tooltip": { fontFamily: "var(--font-sans)" },
            ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-sans)" },
          }),
        ),
      ],
    });

    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;

    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      view.destroy();
      viewRef.current = null;
    };
    // Re-create only when SQL dialect engine changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  // Sync external value updates (e.g. Format SQL or loading Saved Script)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // Typing echoes our own onChange back as `value`: skip the O(n) doc comparison.
    if (value === lastEmittedRef.current) return;
    const current = view.state.doc.toString();
    lastEmittedRef.current = value;
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  // Sync dark theme dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure(buildIdeChromeTheme(isDark)),
    });
  }, [isDark]);

  // Sync editor font size dynamically from Settings (P3-01)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: fontCompartment.current.reconfigure(
        EditorView.theme({
          "&": { fontSize: `${fontSize}px`, fontFamily: "var(--font-sans)" },
          ".cm-scroller": { fontFamily: "var(--font-sans)", lineHeight: "1.5" },
          ".cm-tooltip": { fontFamily: "var(--font-sans)" },
          ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-sans)" },
        }),
      ),
    });
  }, [fontSize]);

  // Sync tab size, word wrap, and line numbers dynamically (P3-01)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: prefsCompartment.current.reconfigure([
        ...(editorShowLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
        ...(editorWordWrap ? [EditorView.lineWrapping] : []),
        EditorState.tabSize.of(editorTabSize),
        indentUnit.of(" ".repeat(editorTabSize)),
      ]),
    });
  }, [editorShowLineNumbers, editorWordWrap, editorTabSize]);

  // U-10: Recompute completion index & hover extension ONLY when schemaCache/engine/snippets change
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const compiled = compiledForRef.current;
    if (
      compiled &&
      compiled.cache === schemaCache &&
      compiled.engine === engine &&
      compiled.snippetsCount === customSnippets.length
    ) {
      return;
    }
    completionIndexRef.current = compileCompletionIndex(schemaCache, engine);
    compiledForRef.current = { cache: schemaCache, engine, snippetsCount: customSnippets.length };
    view.dispatch({
      effects: schemaCompartment.current.reconfigure([
        autocompletion({
          override: [buildSchemaCompletionSource(completionIndexRef.current, engine, customSnippets)],
        }),
        buildSqlHoverExtension(schemaCache, engine),
      ]),
    });
  }, [schemaCache, engine, customSnippets]);

  // U-25: Push SQL error squiggles into CodeMirror `@codemirror/lint` at exact `line:col`
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const diagnostics: Diagnostic[] = errors.map((err) => {
      const clampedLine = Math.max(1, Math.min(err.line, doc.lines));
      const lineInfo = doc.line(clampedLine);
      const from = Math.min(lineInfo.from + Math.max(0, (err.col ?? 1) - 1), lineInfo.to);
      const to = Math.min(lineInfo.to, Math.max(from + 1, lineInfo.to));
      return {
        from,
        to,
        severity: "error",
        message: err.message,
      };
    });
    view.dispatch(setDiagnostics(view.state, diagnostics));
  }, [errors]);

  return (
    <div
      ref={containerRef}
      style={accentColor ? { borderTop: `2px solid ${accentColor}` } : undefined}
      className="h-full w-full overflow-hidden bg-background"
    />
  );
});
