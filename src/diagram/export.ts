/**
 * Diagram exporters: standalone SVG, PNG (2x HiDPI base64), Mermaid `erDiagram`, and DBML.
 * Adapted from plc-sql-visualizer.
 */

import { getBounds } from "./geometry";
import { tableLabel } from "./layout";
import type { DiagramModel, DiagramNode } from "./types";

/** Attribute marking UI-only SVG elements (grid, hit targets) stripped on export. */
export const EXPORT_SKIP = "data-export-skip";

export function toStandaloneSvg(source: SVGSVGElement, nodes: DiagramNode[]): string {
  const bounds = getBounds(nodes);
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);

  const clone = source.cloneNode(true) as SVGSVGElement;
  const root = clone.querySelector("g[data-diagram-root]");
  if (root) root.setAttribute("transform", `translate(${-bounds.minX}, ${-bounds.minY})`);

  // Inline computed styles BEFORE removing skipped elements so indices stay aligned.
  const originals = source.querySelectorAll<SVGElement>("*");
  const clones = clone.querySelectorAll<SVGElement>("*");
  originals.forEach((original, i) => {
    const target = clones[i];
    if (!target) return;
    const style = window.getComputedStyle(original);
    const fill = style.fill;
    const stroke = style.stroke;
    if (fill && fill !== "none") target.setAttribute("fill", fill);
    if (stroke && stroke !== "none") target.setAttribute("stroke", stroke);
    if (style.fontSize) target.setAttribute("font-size", style.fontSize);
    if (style.fontWeight) target.setAttribute("font-weight", style.fontWeight);
    if (style.fontFamily) target.setAttribute("font-family", style.fontFamily);
    target.style.opacity = "";
    target.removeAttribute("class");
  });

  clone.querySelectorAll(`[${EXPORT_SKIP}], defs`).forEach((el) => el.remove());

  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(Math.round(width)));
  clone.setAttribute("height", String(Math.round(height)));
  clone.setAttribute("viewBox", `0 0 ${Math.round(width)} ${Math.round(height)}`);
  clone.removeAttribute("class");
  clone.style.cssText = "";

  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

/** Renders standalone SVG to a PNG base64 string (without `data:image/png;base64,` prefix). */
export async function svgToPngBase64(
  svg: string,
  background: string,
  scale = 2,
): Promise<string | null> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const image = await loadImage(url);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, image.width * scale);
    canvas.height = Math.max(1, image.height * scale);

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    const dataUrl = canvas.toDataURL("image/png");
    const comma = dataUrl.indexOf(",");
    return comma >= 0 ? dataUrl.slice(comma + 1) : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function toMermaid(model: DiagramModel): string {
  const safeWord = /^[*A-Za-z_À-ÿ][\w\-[\]().,À-ÿ*]*$/;
  const word = (s: string) => (safeWord.test(s) ? s : `\`${s.replace(/`/g, "")}\``);
  const byId = new Map(model.tables.map((table) => [table.id, table]));
  const entity = (id: string) => {
    const table = byId.get(id);
    const name = table ? tableLabel(table) : id;
    return safeWord.test(name) ? name : `"${name.replace(/"/g, "")}"`;
  };

  const lines = ["erDiagram"];

  for (const table of model.tables) {
    lines.push(`  ${entity(table.id)} {`);
    for (const column of table.columns) {
      const keys = [
        column.primaryKey && "PK",
        column.foreignKey && "FK",
        column.unique && !column.primaryKey && "UK",
      ]
        .filter(Boolean)
        .join(",");
      const comment = column.comment
        ? ` "${column.comment.replace(/"/g, "'").replace(/\s+/g, " ")}"`
        : "";
      lines.push(
        `    ${word(column.type)} ${word(column.name)}${keys ? ` ${keys}` : ""}${comment}`,
      );
    }
    lines.push("  }");
  }

  for (const relation of model.relations) {
    const left = relation.optional ? "|o" : "||";
    const right = relation.oneToOne ? "o|" : "o{";
    const label = relation.name ?? relation.fromColumns.join(", ");
    lines.push(
      `  ${entity(relation.toTableId)} ${left}--${right} ${entity(relation.fromTableId)} : "${label}"`,
    );
  }

  return lines.join("\n");
}

export function toDbml(model: DiagramModel): string {
  const quote = (s: string) => (/^[A-Za-z_]\w*$/.test(s) ? s : `"${s.replace(/"/g, "")}"`);
  const note = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const byId = new Map(model.tables.map((table) => [table.id, table]));
  const blocks: string[] = [];

  for (const table of model.tables) {
    const head = table.schema
      ? `Table ${quote(table.schema)}.${quote(table.name)} {`
      : `Table ${quote(table.name)} {`;
    const lines = [head];

    for (const column of table.columns) {
      const settings = [
        column.primaryKey && "pk",
        column.autoIncrement && "increment",
        column.unique && !column.primaryKey && "unique",
        column.notNull && !column.primaryKey && "not null",
        column.defaultValue && `default: \`${column.defaultValue}\``,
        column.comment && `note: ${note(column.comment)}`,
      ].filter(Boolean);
      const suffix = settings.length ? ` [${settings.join(", ")}]` : "";
      const type = /\s/.test(column.type) ? `"${column.type}"` : column.type;
      lines.push(`  ${quote(column.name)} ${type}${suffix}`);
    }

    if (table.comment) lines.push(`  Note: ${note(table.comment)}`);
    lines.push("}");
    blocks.push(lines.join("\n"));
  }

  for (const relation of model.relations) {
    const from = byId.get(relation.fromTableId);
    const to = byId.get(relation.toTableId);
    if (!from || !to) continue;
    const symbol = relation.oneToOne ? "-" : ">";
    const fromCols =
      relation.fromColumns.length > 1
        ? `(${relation.fromColumns.map(quote).join(", ")})`
        : quote(relation.fromColumns[0]);
    const toCols =
      relation.toColumns.length > 1
        ? `(${relation.toColumns.map(quote).join(", ")})`
        : quote(relation.toColumns[0] ?? "id");
    blocks.push(`Ref: ${quote(from.name)}.${fromCols} ${symbol} ${quote(to.name)}.${toCols}`);
  }

  return blocks.join("\n\n");
}
