export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };
export type JsonPath = (string | number)[];

export type JsonParseResult =
  | { ok: true; value: JsonValue }
  | { ok: false; error: string; line?: number; col?: number };

/** Parses JSON and, on failure, resolves the error offset to a 1-based line/column. */
export function parseJson(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) as JsonValue };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // V8: "... at position 42" or "... (line 3 column 5)"
    const lineCol = /line (\d+) column (\d+)/.exec(message);
    if (lineCol) return { ok: false, error: message, line: +lineCol[1], col: +lineCol[2] };
    const pos = /position (\d+)/.exec(message);
    if (pos) {
      const before = text.slice(0, Number(pos[1]));
      const line = before.split("\n").length;
      const col = before.length - before.lastIndexOf("\n");
      return { ok: false, error: message, line, col };
    }
    return { ok: false, error: message };
  }
}

export const formatJson = (value: unknown) => JSON.stringify(value, null, 2);
export const compactJson = (value: unknown) => JSON.stringify(value);

/** Pretty-prints `text` if it is valid JSON, otherwise returns it unchanged. */
export function tryFormatJson(text: string): string {
  const res = parseJson(text);
  return res.ok ? formatJson(res.value) : text;
}

/** True for a JSON object or array (the values worth showing as a tree). */
export function isJsonContainerText(text: string): boolean {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return false;
  return parseJson(t).ok;
}

export const isPlainObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// ─── MongoDB Extended JSON ────────────────────────────────────────────────────

export interface ExtJsonScalar {
  /** Shell-style label, e.g. `ObjectId`, `ISODate`. */
  label: string;
  /** The wrapper key, e.g. `$oid`. */
  key: string;
  /** The editable inner value as text. */
  text: string;
  /** Whether `text` is shown quoted, as the shell does for strings. */
  quoted: boolean;
}

const EXT_LABELS: Record<string, string> = {
  $oid: "ObjectId",
  $date: "ISODate",
  $numberLong: "NumberLong",
  $numberInt: "NumberInt",
  $numberDouble: "Double",
  $numberDecimal: "NumberDecimal",
  $uuid: "UUID",
  $symbol: "Symbol",
  $minKey: "MinKey",
  $maxKey: "MaxKey",
  $undefined: "undefined",
};

/**
 * Recognises single-key Extended JSON wrappers (`{"$oid": "…"}`, `{"$date": …}`)
 * so they render like the Mongo shell instead of as nested objects.
 */
export function asExtJsonScalar(value: JsonValue): ExtJsonScalar | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const key = keys[0];
    const label = EXT_LABELS[key];
    if (!label) {
      if (key === "$binary" && isPlainObject(value.$binary)) {
        const b = value.$binary;
        return { label: "Binary", key, text: String(b.base64 ?? ""), quoted: true };
      }
      if (key === "$timestamp" && isPlainObject(value.$timestamp)) {
        const ts = value.$timestamp;
        return { label: "Timestamp", key, text: `${ts.t ?? 0}, ${ts.i ?? 0}`, quoted: false };
      }
      if (key === "$regularExpression" && isPlainObject(value.$regularExpression)) {
        const r = value.$regularExpression;
        return { label: "RegExp", key, text: `/${r.pattern ?? ""}/${r.options ?? ""}`, quoted: false };
      }
      return null;
    }
    const inner = value[key];
    if (key === "$date" && isPlainObject(inner) && typeof inner.$numberLong === "string") {
      return { label, key, text: inner.$numberLong, quoted: false };
    }
    if (typeof inner === "string") return { label, key, text: inner, quoted: true };
    if (typeof inner === "number" || typeof inner === "boolean") {
      return { label, key, text: String(inner), quoted: false };
    }
  }
  return null;
}

/** Rewrites the inner value of an editable Extended JSON wrapper. */
export function withExtJsonText(original: JsonValue, text: string): JsonValue {
  const scalar = asExtJsonScalar(original);
  if (!scalar || !isPlainObject(original)) return original;
  const inner = original[scalar.key];
  if (scalar.key === "$date" && isPlainObject(inner)) return { $date: { $numberLong: text } };
  if (typeof inner === "string") return { [scalar.key]: text };
  if (typeof inner === "number") {
    const n = Number(text);
    return { [scalar.key]: Number.isFinite(n) ? n : inner };
  }
  return original;
}

/** Whether a wrapper's inner value can be edited inline. */
export function isEditableExtJson(value: JsonValue): boolean {
  const s = asExtJsonScalar(value);
  return !!s && ["$oid", "$date", "$numberLong", "$numberInt", "$numberDouble", "$numberDecimal", "$uuid", "$symbol"].includes(s.key);
}

// ─── Immutable path updates ──────────────────────────────────────────────────

export function getAtPath(root: JsonValue, path: JsonPath): JsonValue | undefined {
  let cur: JsonValue | undefined = root;
  for (const seg of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[seg as number] : (cur as JsonObject)[seg as string];
  }
  return cur;
}

/** Returns a copy of `root` with the node at `path` replaced (or removed when `next` is undefined). */
export function updateAtPath(
  root: JsonValue,
  path: JsonPath,
  next: JsonValue | undefined,
): JsonValue {
  if (path.length === 0) return next ?? null;
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = root.slice();
    const idx = head as number;
    if (rest.length === 0 && next === undefined) copy.splice(idx, 1);
    else copy[idx] = updateAtPath(copy[idx], rest, next);
    return copy;
  }
  if (isPlainObject(root)) {
    const key = head as string;
    if (rest.length === 0 && next === undefined) {
      const { [key]: _removed, ...remaining } = root;
      return remaining;
    }
    return { ...root, [key]: updateAtPath(root[key], rest, next) };
  }
  return root;
}

/** Renames an object member in place, keeping its position among the keys. */
export function renameKeyAtPath(
  root: JsonValue,
  parentPath: JsonPath,
  oldKey: string,
  newKey: string,
): JsonValue {
  const parent = getAtPath(root, parentPath);
  if (!isPlainObject(parent) || oldKey === newKey || newKey in parent) return root;
  const renamed: JsonObject = {};
  for (const [k, v] of Object.entries(parent)) renamed[k === oldKey ? newKey : k] = v;
  return updateAtPath(root, parentPath, renamed);
}

/** Picks a key like `field`, `field_1`, … that is free in `obj`. */
export function uniqueKey(obj: JsonObject, base = "field"): string {
  if (!(base in obj)) return base;
  let i = 1;
  while (`${base}_${i}` in obj) i += 1;
  return `${base}_${i}`;
}

/** Shell-like one-line preview of a value, cut at `max` characters. */
export function previewJson(value: JsonValue, max = 120): string {
  const ext = asExtJsonScalar(value);
  const text = ext
    ? `${ext.label}(${ext.quoted ? JSON.stringify(ext.text) : ext.text})`
    : typeof value === "string"
      ? value
      : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
