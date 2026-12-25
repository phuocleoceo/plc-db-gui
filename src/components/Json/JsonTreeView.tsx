import { ChevronDown, ChevronRight, Copy, Plus, Trash2 } from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/cn";
import {
  asExtJsonScalar,
  compactJson,
  formatJson,
  isEditableExtJson,
  isPlainObject,
  JsonNumber,
  parseJsonLossless,
  renameKeyAtPath,
  uniqueKey,
  updateAtPath,
  withExtJsonText,
  type JsonPath,
  type JsonValue,
} from "../../lib/json";

/** Children rendered per container before a "show more" row (keeps huge arrays cheap). */
const CHILD_PAGE = 100;
/** Strings longer than this are cut in the tree; the full text shows on edit / hover. */
const STRING_PREVIEW = 400;

type EditPart = "key" | "value";
interface EditTarget {
  pathKey: string;
  part: EditPart;
}

interface TreeCtx {
  root: JsonValue;
  editable: boolean;
  defaultExpandDepth: number;
  onChange: (next: JsonValue) => void;
  edit: EditTarget | null;
  setEdit: (target: EditTarget | null) => void;
}

const Ctx = createContext<TreeCtx | null>(null);

const pathKeyOf = (path: JsonPath) => JSON.stringify(path);

const copyText = (text: string) => {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
};

export interface JsonTreeViewProps {
  value: JsonValue;
  editable?: boolean;
  onChange?: (next: JsonValue) => void;
  /** Containers shallower than this start expanded (0 = all collapsed). */
  defaultExpandDepth?: number;
  className?: string;
}

/**
 * Collapsible, syntax-coloured JSON tree. Extended JSON wrappers render like the
 * Mongo shell (`ObjectId("…")`, `ISODate("…")`). With `editable`, double-click a
 * key or value to edit it inline; hover a row to add a child or delete it.
 */
export function JsonTreeView({
  value,
  editable = false,
  onChange,
  defaultExpandDepth = 1,
  className,
}: JsonTreeViewProps) {
  const [edit, setEdit] = useState<EditTarget | null>(null);
  // Stable context: a parent re-render must not re-render every node of every tree.
  const ctx = useMemo<TreeCtx>(
    () => ({
      root: value,
      editable: editable && !!onChange,
      defaultExpandDepth,
      onChange: onChange ?? (() => undefined),
      edit,
      setEdit,
    }),
    [value, editable, onChange, defaultExpandDepth, edit],
  );

  const isContainer =
    Array.isArray(value) || (isPlainObject(value) && !asExtJsonScalar(value));

  return (
    <Ctx.Provider value={ctx}>
      <div
        className={cn(
          "font-mono text-[11px] leading-4.5 text-foreground",
          className,
        )}
      >
        {isContainer ? (
          <ContainerChildren value={value} path={[]} depth={0} />
        ) : (
          <JsonNode name={null} value={value} path={[]} depth={0} />
        )}
        {isContainer && ctx.editable && <AddRow path={[]} depth={0} />}
      </div>
    </Ctx.Provider>
  );
}

function ContainerChildren({
  value,
  path,
  depth,
}: {
  value: JsonValue;
  path: JsonPath;
  depth: number;
}) {
  const [limit, setLimit] = useState(CHILD_PAGE);
  const entries: [string | number, JsonValue][] = Array.isArray(value)
    ? value.map((v, i) => [i, v])
    : Object.entries(value as Record<string, JsonValue>);

  const shown = entries.slice(0, limit);
  const remaining = entries.length - shown.length;

  if (entries.length === 0) {
    return (
      <div
        className="text-muted italic"
        style={{ paddingLeft: indent(depth) + 18 }}
      >
        {Array.isArray(value) ? "empty array" : "empty object"}
      </div>
    );
  }

  return (
    <>
      {shown.map(([k, v]) => (
        <JsonNode
          key={String(k)}
          name={k}
          value={v}
          path={[...path, k]}
          depth={depth}
        />
      ))}
      {remaining > 0 && (
        <button
          type="button"
          onClick={() => setLimit((l) => l + CHILD_PAGE * 5)}
          className="my-0.5 rounded px-1.5 text-[10px] text-primary hover:bg-surface-muted"
          style={{ marginLeft: indent(depth) + 18 }}
        >
          Show {Math.min(remaining, CHILD_PAGE * 5)} more of {remaining}{" "}
          remaining…
        </button>
      )}
    </>
  );
}

const indent = (depth: number) => depth * 16 + 4;

const JsonNode = memo(function JsonNode({
  name,
  value,
  path,
  depth,
}: {
  name: string | number | null;
  value: JsonValue;
  path: JsonPath;
  depth: number;
}) {
  const ctx = useContext(Ctx)!;
  const ext = asExtJsonScalar(value);
  const isArray = Array.isArray(value);
  const isObject = isPlainObject(value) && !ext;
  const isContainer = isArray || isObject;
  const [open, setOpen] = useState(depth < ctx.defaultExpandDepth);

  const pathKey = pathKeyOf(path);
  const editingKey = ctx.edit?.pathKey === pathKey && ctx.edit.part === "key";
  const editingValue =
    ctx.edit?.pathKey === pathKey && ctx.edit.part === "value";
  const canEditValue =
    ctx.editable && !isContainer && (!ext || isEditableExtJson(value));
  const canRenameKey = ctx.editable && typeof name === "string";

  const commitValue = (text: string) => {
    ctx.setEdit(null);
    let next: JsonValue;
    if (ext) next = withExtJsonText(value, text);
    else if (typeof value === "string") next = text;
    else {
      // Numbers / booleans / null: parse as a JSON literal, fall back to a string.
      const parsed = parseJsonLossless(text);
      next = parsed.ok ? parsed.value : text;
    }
    if (compactJson(next) !== compactJson(value)) {
      ctx.onChange(updateAtPath(ctx.root, path, next));
    }
  };

  const commitKey = (text: string) => {
    ctx.setEdit(null);
    const newKey = text.trim();
    if (!newKey || typeof name !== "string" || newKey === name) return;
    ctx.onChange(renameKeyAtPath(ctx.root, path.slice(0, -1), name, newKey));
  };

  const addChild = () => {
    if (isArray) {
      const arr = value as JsonValue[];
      ctx.onChange(updateAtPath(ctx.root, [...path, arr.length], ""));
      ctx.setEdit({ pathKey: pathKeyOf([...path, arr.length]), part: "value" });
    } else if (isObject) {
      const key = uniqueKey(value as Record<string, JsonValue>);
      ctx.onChange(updateAtPath(ctx.root, [...path, key], ""));
      ctx.setEdit({ pathKey: pathKeyOf([...path, key]), part: "key" });
    }
    setOpen(true);
  };

  const count = isArray
    ? (value as JsonValue[]).length
    : isObject
      ? Object.keys(value as object).length
      : 0;

  return (
    <div>
      <div
        className="group flex min-w-0 items-center gap-1 rounded pr-1 hover:bg-surface-muted/70"
        style={{ paddingLeft: indent(depth) }}
      >
        <span className="flex w-3.5 shrink-0 justify-center">
          {isContainer && (
            <button
              type="button"
              aria-label={open ? "Collapse" : "Expand"}
              onClick={() => setOpen((o) => !o)}
              className="text-muted hover:text-foreground"
            >
              {open ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>
          )}
        </span>

        {name !== null &&
          (editingKey ? (
            <InlineInput
              initial={String(name)}
              onCommit={commitKey}
              onCancel={() => ctx.setEdit(null)}
            />
          ) : (
            <span
              className={cn(
                "shrink-0",
                typeof name === "number"
                  ? "text-(--json-punct)"
                  : "text-(--json-key)",
                canRenameKey && "cursor-text",
              )}
              onDoubleClick={() =>
                canRenameKey && ctx.setEdit({ pathKey, part: "key" })
              }
              onClick={() => isContainer && setOpen((o) => !o)}
            >
              {name}
            </span>
          ))}
        {name !== null && (
          <span className="shrink-0 text-(--json-punct)">:</span>
        )}

        <span className="min-w-0 flex-1 truncate">
          {editingValue ? (
            <InlineInput
              initial={
                ext
                  ? ext.text
                  : typeof value === "string"
                    ? value
                    : compactJson(value)
              }
              onCommit={commitValue}
              onCancel={() => ctx.setEdit(null)}
            />
          ) : isContainer ? (
            <button
              type="button"
              className="text-[10px] text-muted hover:text-foreground"
              onClick={() => setOpen((o) => !o)}
            >
              {isArray ? `Array (${count})` : `Object (${count})`}
            </button>
          ) : (
            <span
              className={canEditValue ? "cursor-text" : undefined}
              onDoubleClick={() =>
                canEditValue && ctx.setEdit({ pathKey, part: "value" })
              }
            >
              <ScalarValue value={value} />
            </span>
          )}
        </span>

        <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <RowAction
            title="Copy value"
            onClick={() =>
              copyText(typeof value === "string" ? value : formatJson(value))
            }
          >
            <Copy className="h-3 w-3" />
          </RowAction>
          {ctx.editable && isContainer && (
            <RowAction
              title={isArray ? "Append item" : "Add field"}
              onClick={addChild}
            >
              <Plus className="h-3 w-3" />
            </RowAction>
          )}
          {ctx.editable && path.length > 0 && (
            <RowAction
              title="Delete"
              danger
              onClick={() =>
                ctx.onChange(updateAtPath(ctx.root, path, undefined))
              }
            >
              <Trash2 className="h-3 w-3" />
            </RowAction>
          )}
        </span>
      </div>

      {isContainer && open && (
        <ContainerChildren value={value} path={path} depth={depth + 1} />
      )}
    </div>
  );
});

function ScalarValue({ value }: { value: JsonValue }) {
  const ext = asExtJsonScalar(value);
  if (ext) {
    return (
      <span title={ext.text}>
        <span className="text-(--json-ext)">{ext.label}</span>
        <span className="text-(--json-punct)">(</span>
        <span
          className={
            ext.quoted ? "text-(--json-string)" : "text-(--json-number)"
          }
        >
          {ext.quoted ? `"${ext.text}"` : ext.text}
        </span>
        <span className="text-(--json-punct)">)</span>
      </span>
    );
  }
  if (value === null)
    return <span className="italic text-(--json-null)">null</span>;
  if (typeof value === "boolean")
    return (
      <span className="font-semibold text-(--json-bool)">{String(value)}</span>
    );
  if (typeof value === "number")
    return <span className="text-(--json-number)">{value}</span>;
  if (value instanceof JsonNumber)
    return <span className="text-(--json-number)">{value.raw}</span>;
  if (typeof value === "string") {
    const cut = value.length > STRING_PREVIEW;
    return (
      <span
        className="text-(--json-string)"
        title={value.length > 60 ? value.slice(0, 4000) : undefined}
      >
        "{cut ? `${value.slice(0, STRING_PREVIEW)}…` : value}"
        {cut && (
          <span className="ml-1 text-[10px] text-muted">
            ({value.length} chars)
          </span>
        )}
      </span>
    );
  }
  // Non-scalar Extended JSON wrapper we do not special-case: show compact JSON.
  return <span className="text-(--json-ext)">{compactJson(value)}</span>;
}

function RowAction({
  title,
  onClick,
  danger,
  children,
}: {
  title: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        "rounded p-0.5 text-muted hover:bg-surface hover:text-foreground",
        danger && "hover:text-danger",
      )}
    >
      {children}
    </button>
  );
}

function AddRow({ path, depth }: { path: JsonPath; depth: number }) {
  const ctx = useContext(Ctx)!;
  const root = ctx.root;
  const add = () => {
    if (Array.isArray(root)) {
      ctx.onChange(updateAtPath(root, [...path, root.length], ""));
      ctx.setEdit({
        pathKey: pathKeyOf([...path, root.length]),
        part: "value",
      });
    } else if (isPlainObject(root)) {
      const key = uniqueKey(root);
      ctx.onChange(updateAtPath(root, [...path, key], ""));
      ctx.setEdit({ pathKey: pathKeyOf([...path, key]), part: "key" });
    }
  };
  return (
    <button
      type="button"
      onClick={add}
      className="mt-1 flex items-center gap-1 rounded px-1.5 py-0.5 font-sans text-[11px] text-primary hover:bg-surface-muted"
      style={{ marginLeft: indent(depth) + 18 }}
    >
      <Plus className="h-3 w-3" />{" "}
      {Array.isArray(root) ? "Append item" : "Add field"}
    </button>
  );
}

function InlineInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) onCommit(text);
    else onCancel();
  };

  return (
    <input
      ref={ref}
      data-json-inline-input=""
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
      className="h-4 min-w-32 max-w-full rounded-sm border border-primary bg-input px-1 font-mono text-[11px] text-foreground outline-none"
      style={{ width: `${Math.min(Math.max(text.length + 2, 10), 80)}ch` }}
    />
  );
}
