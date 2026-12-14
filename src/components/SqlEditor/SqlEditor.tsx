import { autocompletion, type CompletionContext } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  MSSQL,
  MySQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql as sqlLang,
} from "@codemirror/lang-sql";
import { searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { useEffect, useImperativeHandle, useRef } from "react";
import type { DatabaseEngine, SchemaCache } from "../../lib/bindings";

export interface SqlEditorHandle {
  getSelectionOrAll: () => { text: string; hasSelection: boolean; cursorOffset: number };
  focus: () => void;
  goToLine: (line: number, col?: number) => void;
}

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  engine: DatabaseEngine;
  schemaCache: SchemaCache | null;
  isDark: boolean;
  onRunAll?: () => void;
  onRunAtCursor?: () => void;
  onSave?: () => void;
  editorRef?: React.RefObject<SqlEditorHandle | null>;
}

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
    default:
      return StandardSQL;
  }
}

function buildSchemaCompletionSource(cache: SchemaCache | null) {
  return (context: CompletionContext) => {
    if (!cache) return null;
    const word = context.matchBefore(/[\w.$]+/);
    if (!word || (word.from === word.to && !context.explicit)) return null;

    const text = word.text;
    const dotIdx = text.lastIndexOf(".");

    // Alias or table-qualified completion: `u.email` or `public.users`
    if (dotIdx >= 0) {
      const qualifier = text.slice(0, dotIdx).toLowerCase();
      const docText = context.state.doc.toString();
      const aliasMatch = new RegExp(
        `(?:FROM|JOIN|UPDATE)\\s+["\`\\[]?(?:\\w+\\.)?(\\w+)["\`\\]]?\\s+(?:AS\\s+)?${qualifier}\\b`,
        "i",
      ).exec(docText);
      const resolvedTable = (aliasMatch?.[1] ?? qualifier).toLowerCase();

      const matchingTable = cache.tables.find((t) => t.name.toLowerCase() === resolvedTable);
      if (matchingTable) {
        return {
          from: word.from + dotIdx + 1,
          options: matchingTable.columns.map((c) => ({
            label: c.name,
            type: "property",
            detail: c.dataType,
          })),
        };
      }
    }

    const options = [
      ...cache.tables.map((t) => ({
        label: t.name,
        type: "class",
        detail: t.schema ?? t.kind,
      })),
      ...cache.tables.flatMap((t) =>
        t.columns.map((c) => ({
          label: c.name,
          type: "property",
          detail: `${t.name}.${c.name} (${c.dataType})`,
        })),
      ),
    ];

    return { from: word.from, options };
  };
}

export function SqlEditor({
  value,
  onChange,
  engine,
  schemaCache,
  isDark,
  onRunAll,
  onRunAtCursor,
  onSave,
  editorRef,
}: SqlEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartment = useRef(new Compartment());
  const schemaCompartment = useRef(new Compartment());
  const callbacksRef = useRef({ onChange, onRunAll, onRunAtCursor, onSave });
  callbacksRef.current = { onChange, onRunAll, onRunAtCursor, onSave };

  useImperativeHandle(editorRef, () => ({
    getSelectionOrAll: () => {
      const view = viewRef.current;
      if (!view) return { text: value, hasSelection: false, cursorOffset: 0 };
      const sel = view.state.selection.main;
      const hasSelection = sel.from !== sel.to;
      return {
        text: hasSelection ? view.state.sliceDoc(sel.from, sel.to) : view.state.doc.toString(),
        hasSelection,
        cursorOffset: sel.head,
      };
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
  }));

  useEffect(() => {
    if (!containerRef.current) return;

    const schemaObj: Record<string, string[]> = {};
    if (schemaCache) {
      for (const t of schemaCache.tables) {
        schemaObj[t.name] = t.columns.map((c) => c.name);
      }
    }

    const customKeymap = keymap.of([
      {
        key: "Mod-Enter",
        run: () => {
          callbacksRef.current.onRunAll?.();
          return true;
        },
      },
      {
        key: "Shift-Mod-Enter",
        run: () => {
          callbacksRef.current.onRunAtCursor?.();
          return true;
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

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        placeholder("-- Write SQL here (Cmd/Ctrl+Enter to run, Shift+Cmd/Ctrl+Enter for cursor statement)..."),
        sqlLang({
          dialect: dialectForEngine(engine),
          schema: schemaObj,
          upperCaseKeywords: true,
        }),
        schemaCompartment.current.of(
          autocompletion({
            override: [buildSchemaCompletionSource(schemaCache)],
          }),
        ),
        themeCompartment.current.of(isDark ? oneDark : []),
        customKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            callbacksRef.current.onChange(update.state.doc.toString());
          }
        }),
        EditorView.theme({
          "&": { height: "100%", fontSize: "13px" },
          ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono)" },
        }),
      ],
    });

    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Re-create only when engine changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  // Sync external value updates (e.g. SQL Format or loading Saved Script)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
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
      effects: themeCompartment.current.reconfigure(isDark ? oneDark : []),
    });
  }, [isDark]);

  // Refresh autocomplete when schema cache updates
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: schemaCompartment.current.reconfigure(
        autocompletion({ override: [buildSchemaCompletionSource(schemaCache)] }),
      ),
    });
  }, [schemaCache]);

  return <div ref={containerRef} className="h-full w-full overflow-hidden bg-background" />;
}
