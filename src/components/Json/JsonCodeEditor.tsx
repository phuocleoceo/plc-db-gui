import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { json, jsonParseLinter } from "@codemirror/lang-json";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { lintGutter, linter } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useImperativeHandle, useRef } from "react";

export interface JsonCodeEditorHandle {
  focus: () => void;
  /** Moves the cursor to a 1-based line/column and scrolls it into view. */
  goTo: (line: number, col?: number) => void;
}

interface JsonCodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  isDark: boolean;
  readOnly?: boolean;
  /** Show inline parse errors (off for values that are not meant to be JSON). */
  lint?: boolean;
  lineWrapping?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Mod-S inside the editor. */
  onSave?: () => void;
  className?: string;
  editorRef?: React.Ref<JsonCodeEditorHandle>;
}

/** Colours come from the `--json-*` CSS tokens, so light/dark switch with the app theme. */
const jsonHighlightStyle = HighlightStyle.define([
  { tag: tags.propertyName, color: "var(--json-key)" },
  { tag: tags.string, color: "var(--json-string)" },
  { tag: tags.number, color: "var(--json-number)" },
  { tag: tags.bool, color: "var(--json-bool)", fontWeight: "600" },
  { tag: tags.null, color: "var(--json-null)", fontStyle: "italic" },
  { tag: [tags.brace, tags.squareBracket, tags.separator, tags.punctuation], color: "var(--json-punct)" },
  { tag: tags.invalid, color: "var(--danger)" },
]);

function chromeTheme(isDark: boolean) {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        fontSize: "11px",
        fontFamily: "var(--font-sans)",
        backgroundColor: "var(--input-bg)",
        color: "var(--fg)",
      },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-sans)", lineHeight: "1.55" },
      ".cm-content": { caretColor: "var(--primary)" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--primary)" },
      ".cm-gutters": {
        backgroundColor: "var(--surface)",
        color: "var(--muted)",
        borderRight: "1px solid var(--border)",
      },
      ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--primary) 6%, transparent)" },
      ".cm-activeLineGutter": {
        backgroundColor: "color-mix(in srgb, var(--primary) 10%, transparent)",
        color: "var(--fg)",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
        { backgroundColor: "color-mix(in srgb, var(--primary) 28%, transparent)" },
      ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
        backgroundColor: "color-mix(in srgb, var(--success) 25%, transparent)",
        outline: "1px solid color-mix(in srgb, var(--success) 55%, transparent)",
      },
      ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 22%, transparent)" },
      ".cm-foldGutter .cm-gutterElement": { cursor: "pointer", padding: "0 4px" },
      ".cm-foldPlaceholder": {
        backgroundColor: "var(--surface-muted)",
        border: "1px solid var(--border)",
        color: "var(--muted)",
        padding: "0 4px",
      },
      ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--fg)" },
      ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
      ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
      ".cm-textfield": {
        backgroundColor: "var(--input-bg)",
        border: "1px solid var(--border)",
        color: "var(--fg)",
      },
      ".cm-button": { backgroundImage: "none", backgroundColor: "var(--surface-muted)", color: "var(--fg)" },
      ".cm-tooltip": {
        fontFamily: "var(--font-sans)",
        backgroundColor: "var(--surface)",
        border: "1px solid var(--border)",
        color: "var(--fg)",
      },
      ".cm-diagnostic-error": { borderLeftColor: "var(--danger)" },
      ".cm-placeholder": { color: "var(--muted)" },
    },
    { dark: isDark },
  );
}

/** CodeMirror JSON editor: highlighting, folding, bracket matching, lint, search (Mod-F). */
export function JsonCodeEditor({
  value,
  onChange,
  isDark,
  readOnly = false,
  lint = true,
  lineWrapping = false,
  placeholder,
  autoFocus = false,
  onSave,
  className,
  editorRef,
}: JsonCodeEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastEmittedRef = useRef<string>(value);
  const callbacksRef = useRef({ onChange, onSave });
  callbacksRef.current = { onChange, onSave };

  const themeCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const lintCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());

  useImperativeHandle(editorRef, () => ({
    focus: () => viewRef.current?.focus(),
    goTo: (line, col = 1) => {
      const view = viewRef.current;
      if (!view) return;
      const ln = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines));
      const pos = Math.min(ln.from + Math.max(col - 1, 0), ln.to);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    },
  }));

  useEffect(() => {
    if (!containerRef.current) return;
    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onSave?.();
          return true;
        },
      },
    ]);
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        history(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        json(),
        syntaxHighlighting(jsonHighlightStyle),
        EditorState.tabSize.of(2),
        placeholder ? placeholderExt(placeholder) : [],
        lintCompartment.current.of(lint ? [linter(jsonParseLinter(), { delay: 300 }), lintGutter()] : []),
        readOnlyCompartment.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        wrapCompartment.current.of(lineWrapping ? EditorView.lineWrapping : []),
        themeCompartment.current.of(chromeTheme(isDark)),
        saveKeymap,
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            lastEmittedRef.current = next;
            callbacksRef.current.onChange?.(next);
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;
    if (autoFocus) view.focus();
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The editor is created once; props below are synced through compartments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External value changes (Format, Compact, switching keys) replace the document.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || value === lastEmittedRef.current) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      lastEmittedRef.current = value;
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: themeCompartment.current.reconfigure(chromeTheme(isDark)) });
  }, [isDark]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: lintCompartment.current.reconfigure(
        lint ? [linter(jsonParseLinter(), { delay: 300 }), lintGutter()] : [],
      ),
    });
  }, [lint]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: wrapCompartment.current.reconfigure(lineWrapping ? EditorView.lineWrapping : []),
    });
  }, [lineWrapping]);

  return <div ref={containerRef} className={className ?? "h-full min-h-0 overflow-hidden"} />;
}
