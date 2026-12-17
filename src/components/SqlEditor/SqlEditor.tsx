import {
  autocompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  MSSQL,
  PLSQL,
  MySQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql as sqlLang,
} from "@codemirror/lang-sql";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { memo, useEffect, useImperativeHandle, useRef } from "react";
import type { CachedTableMeta, DatabaseEngine, SchemaCache } from "../../lib/bindings";
import { findStatementAtCursor } from "../../lib/sqlSplit";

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
}

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  engine: DatabaseEngine;
  schemaCache: SchemaCache | null;
  isDark: boolean;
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

interface PrecomputedCompletions {
  version: number;
  tableCount: number;
  tableByUpper: Map<string, CachedTableMeta>;
  tableNamesUpper: Set<string>;
  tableOptions: Completion[];
  /** Upper-cased `tableOptions[i].label`, precomputed once per schema load. */
  tableLabelsUpper: string[];
  /** Table options grouped by upper-cased `detail` (schema name or kind) for `schema.` completion. */
  tableOptionsByDetailUpper: Map<string, Completion[]>;
  columnOptionsByTableUpper: Map<string, Completion[]>;
  allTopOptions: Completion[];
}

const SQL_KEYWORDS: Completion[] = [
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "LEFT JOIN",
  "INNER JOIN",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "INSERT INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE FROM",
  "CREATE TABLE",
  "ALTER TABLE",
  "DISTINCT",
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "CASE WHEN",
  "RETURNING",
].map((kw) => ({ label: kw, type: "keyword", boost: -1 }));

/**
 * U-10: Precomputes completion tables ONCE per `SchemaCache.version` so typing on a 10k-table
 * schema responds in < 30ms without scanning or allocating arrays on every keystroke.
 */
function compileCompletionIndex(cache: SchemaCache | null): PrecomputedCompletions | null {
  if (!cache) return null;
  const tableByUpper = new Map<string, CachedTableMeta>();
  const tableNamesUpper = new Set<string>();
  const tableOptions: Completion[] = [];
  const tableLabelsUpper: string[] = [];
  const tableOptionsByDetailUpper = new Map<string, Completion[]>();
  const columnOptionsByTableUpper = new Map<string, Completion[]>();

  for (const t of cache.tables) {
    const upper = t.name.toUpperCase();
    tableNamesUpper.add(upper);
    tableByUpper.set(upper, t);
    if (t.schema) {
      tableByUpper.set(`${t.schema.toUpperCase()}.${upper}`, t);
    }
    const option: Completion = {
      label: t.name,
      type: "class",
      detail: t.schema ?? t.kind,
      boost: 2,
    };
    tableOptions.push(option);
    tableLabelsUpper.push(upper);
    if (option.detail) {
      const detailUpper = option.detail.toUpperCase();
      const group = tableOptionsByDetailUpper.get(detailUpper);
      if (group) group.push(option);
      else tableOptionsByDetailUpper.set(detailUpper, [option]);
    }
    columnOptionsByTableUpper.set(
      upper,
      t.columns.map((c) => ({
        label: c.name,
        type: "property",
        detail: c.isPrimaryKey ? `PK · ${c.dataType}` : c.dataType,
        boost: c.isPrimaryKey ? 3 : 1,
      })),
    );
  }

  // Cap global unqualified column suggestions for giant schemas (table-qualified & referenced tables always show all)
  const fallbackColumns: Completion[] = [];
  if (cache.tables.length <= 200) {
    for (const t of cache.tables) {
      for (const c of t.columns) {
        fallbackColumns.push({
          label: c.name,
          type: "property",
          detail: `${t.name}.${c.name} (${c.dataType})`,
        });
      }
    }
  }

  return {
    version: cache.version ?? 0,
    tableCount: cache.tables.length,
    tableByUpper,
    tableNamesUpper,
    tableOptions,
    tableLabelsUpper,
    tableOptionsByDetailUpper,
    columnOptionsByTableUpper,
    allTopOptions: [...tableOptions, ...fallbackColumns, ...SQL_KEYWORDS],
  };
}

/**
 * Extracts table names & aliases ONLY from the current SQL statement (not the whole document, U-10).
 */
function extractAliasesFromStatement(stmtSql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+["`\[]?(?:(\w+)\.)?(\w+)["`\]]?(?:\s+(?:AS\s+)?(\w+))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stmtSql)) !== null) {
    const tableName = m[2].toUpperCase();
    const alias = m[3]?.toUpperCase();
    aliases.set(tableName, tableName);
    if (alias && !["WHERE", "SET", "ON", "INNER", "LEFT", "RIGHT", "CROSS", "JOIN", "GROUP", "ORDER", "LIMIT", "VALUES"].includes(alias)) {
      aliases.set(alias, tableName);
    }
  }
  return aliases;
}

/** Autocomplete analyses at most this many characters on each side of the cursor. */
const COMPLETION_WINDOW = 8 * 1024;
/** Re-filter the same option list while the user keeps typing identifier characters. */
const COMPLETION_VALID_FOR = /^[\w$]*$/;
const MAX_PREFILTERED_TABLES = 120;

/**
 * Returns the SQL of the statement around `pos`, scanning only a bounded window of the
 * document (snapped to `;` boundaries) instead of splitting the entire script per keystroke.
 */
function statementAroundCursor(
  state: CompletionContext["state"],
  pos: number,
  engine: DatabaseEngine,
): string {
  const docLen = state.doc.length;
  let from = Math.max(0, pos - COMPLETION_WINDOW);
  let to = Math.min(docLen, pos + COMPLETION_WINDOW);
  let text = state.sliceDoc(from, to);
  if (from > 0) {
    // Start right after the first statement terminator so we don't begin mid-statement
    const cut = text.indexOf(";");
    if (cut >= 0 && from + cut < pos) {
      text = text.slice(cut + 1);
      from += cut + 1;
    }
  }
  if (to < docLen) {
    const cut = text.lastIndexOf(";");
    if (cut >= 0 && from + cut >= pos) {
      text = text.slice(0, cut + 1);
      to = from + cut + 1;
    }
  }
  const stmt = findStatementAtCursor(text, pos - from, engine);
  if (stmt) return stmt.sql;
  const rel = pos - from;
  return text.slice(Math.max(0, rel - 500), rel + 500);
}

function buildSchemaCompletionSource(
  index: PrecomputedCompletions | null,
  engine: DatabaseEngine,
) {
  return (context: CompletionContext) => {
    if (!index) return null;
    const word = context.matchBefore(/[\w.$]+/);
    if (!word || (word.from === word.to && !context.explicit)) return null;

    // Scope analysis strictly to the current statement at cursor (U-10)
    const stmtSql = statementAroundCursor(context.state, context.pos, engine);
    const aliases = extractAliasesFromStatement(stmtSql);

    const text = word.text;
    const dotIdx = text.lastIndexOf(".");

    if (dotIdx >= 0) {
      const qualifierUpper = text.slice(0, dotIdx).toUpperCase();
      const resolvedTableUpper = aliases.get(qualifierUpper) ?? qualifierUpper;
      const cols = index.columnOptionsByTableUpper.get(resolvedTableUpper);
      if (cols) {
        return {
          from: word.from + dotIdx + 1,
          options: cols,
          validFor: COMPLETION_VALID_FOR,
        };
      }
      // Schema-qualified table names: `public.` -> tables in `public`
      const schemaTables = index.tableOptionsByDetailUpper.get(qualifierUpper);
      if (schemaTables && schemaTables.length > 0) {
        return {
          from: word.from + dotIdx + 1,
          options: schemaTables,
          validFor: COMPLETION_VALID_FOR,
        };
      }
    }

    // Prioritize columns from tables referenced in the current statement
    const referencedCols: Completion[] = [];
    const seenTables = new Set<string>();
    for (const tblUpper of aliases.values()) {
      if (seenTables.has(tblUpper)) continue;
      seenTables.add(tblUpper);
      const cols = index.columnOptionsByTableUpper.get(tblUpper);
      if (cols) referencedCols.push(...cols);
    }

    const prefixUpper = text.toUpperCase();
    // Pre-filter massive table lists (> 500 tables) to keep autocomplete < 30ms
    if (index.tableCount > 500 && prefixUpper.length > 0) {
      const matched: Completion[] = [];
      let truncated = false;
      const labels = index.tableLabelsUpper;
      for (let i = 0; i < labels.length; i += 1) {
        if (!labels[i].includes(prefixUpper)) continue;
        if (matched.length >= MAX_PREFILTERED_TABLES) {
          truncated = true;
          break;
        }
        matched.push(index.tableOptions[i]);
      }
      return {
        from: word.from,
        options: [...referencedCols, ...matched, ...SQL_KEYWORDS],
        // A truncated list must be recomputed as the prefix grows; a complete one can be re-filtered.
        validFor: truncated ? undefined : COMPLETION_VALID_FOR,
      };
    }

    return {
      from: word.from,
      options: [...referencedCols, ...index.allTopOptions],
      validFor: COMPLETION_VALID_FOR,
    };
  };
}

/** Memoized: only re-renders when its own props change (e.g. `value`), not on every parent render. */
export const SqlEditor = memo(function SqlEditor({
  value,
  onChange,
  engine,
  schemaCache,
  isDark,
  accentColor,
  errors = [],
  onRunCurrent,
  onRunAll,
  onCancel,
  onSave,
  editorRef,
}: SqlEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const themeCompartment = useRef(new Compartment());
  const schemaCompartment = useRef(new Compartment());
  const completionIndexRef = useRef<PrecomputedCompletions | null>(null);
  /** Inputs the current completion index was compiled for (avoids compiling twice on mount). */
  const compiledForRef = useRef<{ cache: SchemaCache | null; engine: DatabaseEngine } | null>(
    null,
  );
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
  }));

  useEffect(() => {
    if (!containerRef.current) return;

    completionIndexRef.current = compileCompletionIndex(schemaCache);
    compiledForRef.current = { cache: schemaCache, engine };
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

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        flashRangeField,
        placeholder(
          "-- Write SQL here (Cmd/Ctrl+Enter to run selection or statement at cursor, Shift+Cmd/Ctrl+Enter to run all)...",
        ),
        sqlLang({
          dialect: dialectForEngine(engine),
          upperCaseKeywords: true,
        }),
        schemaCompartment.current.of(
          autocompletion({
            override: [buildSchemaCompletionSource(completionIndexRef.current, engine)],
          }),
        ),
        themeCompartment.current.of(isDark ? oneDark : []),
        customKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const text = update.state.doc.toString();
            lastEmittedRef.current = text;
            callbacksRef.current.onChange(text);
          }
        }),
        EditorView.theme({
          "&": { height: "100%", fontSize: "13px" },
          ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono)" },
          ".cm-exec-flash": {
            backgroundColor: "color-mix(in srgb, var(--primary) 28%, transparent)",
            borderRadius: "2px",
            transition: "background-color 250ms ease-out",
          },
        }),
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
      effects: themeCompartment.current.reconfigure(isDark ? oneDark : []),
    });
  }, [isDark]);

  // U-10: Recompute completion index ONLY when schemaCache version/reference changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const compiled = compiledForRef.current;
    if (compiled && compiled.cache === schemaCache && compiled.engine === engine) return;
    completionIndexRef.current = compileCompletionIndex(schemaCache);
    compiledForRef.current = { cache: schemaCache, engine };
    view.dispatch({
      effects: schemaCompartment.current.reconfigure(
        autocompletion({
          override: [buildSchemaCompletionSource(completionIndexRef.current, engine)],
        }),
      ),
    });
  }, [schemaCache, engine]);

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
