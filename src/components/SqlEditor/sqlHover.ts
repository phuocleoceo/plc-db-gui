import { hoverTooltip, type Tooltip } from "@codemirror/view";
import type { CachedTableMeta, DatabaseEngine, SchemaCache } from "../../lib/bindings";
import { findStatementAtCursor } from "../../lib/sqlSplit";
import { extractAliasesFromStatement } from "./sqlCompletion";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildTableTooltipDom(table: CachedTableMeta): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-sql-hover-tooltip";
  dom.style.cssText =
    "max-width:360px;max-height:260px;overflow:auto;padding:8px 10px;font-size:11px;line-height:1.4;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--foreground);box-shadow:0 8px 24px rgba(0,0,0,0.22);";
  const qualified = table.schema ? `${table.schema}.${table.name}` : table.name;
  const colsHtml = table.columns
    .slice(0, 25)
    .map(
      (c) =>
        `<div style="display:flex;justify-content:space-between;gap:12px;font-family:var(--font-sans);font-size:10.5px;">` +
        `<span style="font-weight:${c.isPrimaryKey ? "600" : "400"};">${
          c.isPrimaryKey ? "🔑 " : ""
        }${escapeHtml(c.name)}</span>` +
        `<span style="opacity:0.65;">${escapeHtml(c.dataType)}</span>` +
        `</div>`,
    )
    .join("");
  const extra =
    table.columns.length > 25
      ? `<div style="margin-top:4px;opacity:0.65;font-size:10px;">+${table.columns.length - 25} more columns</div>`
      : "";
  dom.innerHTML =
    `<div style="font-weight:600;margin-bottom:4px;display:flex;justify-content:space-between;gap:8px;">` +
    `<span>${escapeHtml(qualified)}</span>` +
    `<span style="opacity:0.65;font-size:10px;text-transform:uppercase;">${escapeHtml(table.kind)}</span>` +
    `</div>` +
    `<div style="border-top:1px solid var(--border);padding-top:4px;display:flex;flex-direction:column;gap:2px;">${colsHtml}</div>` +
    extra;
  return dom;
}

function buildColumnTooltipDom(
  table: CachedTableMeta,
  colName: string,
  dataType: string,
  isPrimaryKey: boolean,
): HTMLElement {
  const dom = document.createElement("div");
  dom.style.cssText =
    "max-width:320px;padding:6px 10px;font-size:11px;line-height:1.4;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--foreground);box-shadow:0 8px 24px rgba(0,0,0,0.22);";
  const qualified = table.schema ? `${table.schema}.${table.name}` : table.name;
  dom.innerHTML =
    `<div style="font-family:var(--font-sans);font-weight:600;">${isPrimaryKey ? "🔑 " : ""}${escapeHtml(colName)} <span style="opacity:0.7;font-weight:400;">${escapeHtml(dataType)}</span></div>` +
    `<div style="margin-top:2px;font-size:10px;opacity:0.7;">Column of ${escapeHtml(qualified)}${isPrimaryKey ? " · Primary Key" : ""}</div>`;
  return dom;
}

/**
 * CodeMirror hover tooltip that shows schema metadata (table columns / column data type)
 * when hovering table names, aliases, or column identifiers in the SQL editor.
 */
export function buildSqlHoverExtension(
  cache: SchemaCache | null,
  engine: DatabaseEngine,
) {
  if (!cache || cache.tables.length === 0) return [];

  const tableByUpper = new Map<string, CachedTableMeta>();
  for (const t of cache.tables) {
    const upper = t.name.toUpperCase();
    if (!tableByUpper.has(upper)) tableByUpper.set(upper, t);
    if (t.schema) {
      tableByUpper.set(`${t.schema.toUpperCase()}.${upper}`, t);
    }
  }

  return hoverTooltip((view, pos): Tooltip | null => {
    const line = view.state.doc.lineAt(pos);
    const rel = pos - line.from;
    const text = line.text;

    // Extract identifier token around cursor (possibly qualified: a.b)
    let start = rel;
    let end = rel;
    while (start > 0 && /[\w.$"`]/.test(text[start - 1])) start -= 1;
    while (end < text.length && /[\w.$"`]/.test(text[end])) end += 1;
    if (start === end) return null;

    const rawToken = text.slice(start, end).replaceAll('"', "").replaceAll("`", "");
    if (!rawToken || (!rawToken.includes(".") && rawToken.length < 2)) return null;
    const upperToken = rawToken.toUpperCase();

    // 1. Direct table match (qualified or unqualified)
    const directTable = tableByUpper.get(upperToken);
    if (directTable) {
      return {
        pos: line.from + start,
        end: line.from + end,
        above: true,
        create: () => ({ dom: buildTableTooltipDom(directTable) }),
      };
    }

    // 2. Qualified alias.column or table.column match (windowed ±8KB for large scripts, P1-07)
    const docLen = view.state.doc.length;
    const winFrom = Math.max(0, pos - 8192);
    const winTo = Math.min(docLen, pos + 8192);
    const winText = view.state.doc.sliceString(winFrom, winTo);
    const stmt = findStatementAtCursor(winText, pos - winFrom, engine);
    const aliases = extractAliasesFromStatement(stmt?.sql ?? winText);

    if (upperToken.includes(".")) {
      const parts = upperToken.split(".");
      const colUpper = parts[parts.length - 1];
      const qualUpper = parts.slice(0, -1).join(".");
      const resolvedTarget = aliases.get(qualUpper) ?? qualUpper;
      const tbl =
        tableByUpper.get(resolvedTarget) ??
        tableByUpper.get(resolvedTarget.split(".").pop() ?? "");
      if (tbl) {
        const col = tbl.columns.find((c) => c.name.toUpperCase() === colUpper);
        if (col) {
          return {
            pos: line.from + start,
            end: line.from + end,
            above: true,
            create: () => ({
              dom: buildColumnTooltipDom(tbl, col.name, col.dataType, col.isPrimaryKey),
            }),
          };
        }
      }
    }

    // 3. Alias itself (hovering `u` in `FROM users u`)
    const aliasedTarget = aliases.get(upperToken);
    if (aliasedTarget) {
      const tbl =
        tableByUpper.get(aliasedTarget) ??
        tableByUpper.get(aliasedTarget.split(".").pop() ?? "");
      if (tbl) {
        return {
          pos: line.from + start,
          end: line.from + end,
          above: true,
          create: () => ({ dom: buildTableTooltipDom(tbl) }),
        };
      }
    }

    // 4. Unqualified column from tables referenced in the current statement
    for (const target of new Set(aliases.values())) {
      const tbl =
        tableByUpper.get(target) ?? tableByUpper.get(target.split(".").pop() ?? "");
      if (!tbl) continue;
      const col = tbl.columns.find((c) => c.name.toUpperCase() === upperToken);
      if (col) {
        return {
          pos: line.from + start,
          end: line.from + end,
          above: true,
          create: () => ({
            dom: buildColumnTooltipDom(tbl, col.name, col.dataType, col.isPrimaryKey),
          }),
        };
      }
    }

    return null;
  });
}
