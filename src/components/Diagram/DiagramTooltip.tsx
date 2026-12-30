/**
 * Event-delegated HTML tooltip portal for columns, tables, and FK edges.
 * Adapted from plc-sql-visualizer so hovering never re-renders the SVG canvas.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const GAP = 12;
const MARGIN = 8;
const MAX_WIDTH = 360;

type TipData =
  | {
      kind: "column";
      name: string;
      type: string;
      badges: string[];
      notNull: boolean;
      autoIncrement: boolean;
      defaultValue?: string;
      fkTargets?: string[];
      comment?: string;
    }
  | {
      kind: "table";
      name: string;
      tableKind?: string;
      columnCount?: number;
      fkCount?: number;
      comment?: string;
    }
  | {
      kind: "relation";
      name: string;
      from: string;
      to: string;
      cardinality: string;
      actions?: string;
    };

interface TipState {
  data: TipData;
  anchor: { left: number; right: number; top: number; height: number };
}

const BADGE_CLASS: Record<string, string> = {
  PK: "bg-amber-500/15 text-amber-600 dark:text-amber-300",
  FK: "bg-sky-500/15 text-sky-600 dark:text-sky-300",
  UK: "bg-violet-500/15 text-violet-600 dark:text-violet-300",
};

const BADGE_LABEL: Record<string, string> = {
  PK: "Primary Key",
  FK: "Foreign Key",
  UK: "Unique",
};

function readTip(element: Element): TipData | null {
  const el = element as HTMLElement;
  const kind = el.dataset.tipKind;
  if (kind === "column") {
    return {
      kind,
      name: el.dataset.tipName ?? "",
      type: el.dataset.tipType ?? "",
      badges: el.dataset.tipBadges ? el.dataset.tipBadges.split(",").filter(Boolean) : [],
      notNull: el.dataset.tipNotNull === "1",
      autoIncrement: el.dataset.tipAuto === "1",
      defaultValue: el.dataset.tipDefault || undefined,
      fkTargets: el.dataset.tipFkTargets
        ? el.dataset.tipFkTargets.split("\n").filter(Boolean)
        : undefined,
      comment: el.dataset.tipComment || undefined,
    };
  }
  if (kind === "table") {
    return {
      kind,
      name: el.dataset.tipName ?? "",
      tableKind: el.dataset.tipTableKind || undefined,
      columnCount: el.dataset.tipColumns ? Number(el.dataset.tipColumns) : undefined,
      fkCount: el.dataset.tipFks ? Number(el.dataset.tipFks) : undefined,
      comment: el.dataset.tipComment || undefined,
    };
  }
  if (kind === "relation") {
    return {
      kind,
      name: el.dataset.tipName ?? "Foreign Key",
      from: el.dataset.tipFrom ?? "",
      to: el.dataset.tipTo ?? "",
      cardinality: el.dataset.tipCardinality ?? "",
      actions: el.dataset.tipActions || undefined,
    };
  }
  return null;
}

export interface DiagramTooltipProps {
  containerRef: React.RefObject<SVGSVGElement | null>;
  disabled: boolean;
}

export function DiagramTooltip({ containerRef, disabled }: DiagramTooltipProps) {
  const [tip, setTip] = useState<TipState | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    const svg = containerRef.current;
    if (!svg || disabled) {
      setTip(null);
      return;
    }

    let current: Element | null = null;

    const onOver = (event: PointerEvent) => {
      const target = (event.target as Element | null)?.closest?.("[data-tip-kind]") ?? null;
      if (target === current) return;
      current = target;
      if (!target) {
        setTip(null);
        return;
      }
      const data = readTip(target);
      if (!data) {
        setTip(null);
        return;
      }
      // For wide curved edges, anchor near the pointer rather than the whole edge bounding box.
      if (data.kind === "relation") {
        setTip({
          data,
          anchor: {
            left: event.clientX,
            right: event.clientX,
            top: event.clientY,
            height: 0,
          },
        });
      } else {
        const rect = target.getBoundingClientRect();
        setTip({
          data,
          anchor: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            height: rect.height,
          },
        });
      }
    };

    const hide = () => {
      current = null;
      setTip(null);
    };

    svg.addEventListener("pointerover", onOver);
    svg.addEventListener("pointerleave", hide);
    svg.addEventListener("wheel", hide, { passive: true });
    svg.addEventListener("pointerdown", hide);
    return () => {
      svg.removeEventListener("pointerover", onOver);
      svg.removeEventListener("pointerleave", hide);
      svg.removeEventListener("wheel", hide);
      svg.removeEventListener("pointerdown", hide);
    };
  }, [containerRef, disabled]);

  useLayoutEffect(() => {
    if (!tip) {
      setPlacement(null);
      return;
    }
    const box = boxRef.current;
    if (!box) return;
    const { width, height } = box.getBoundingClientRect();
    const { anchor } = tip;

    let left = anchor.right + GAP;
    if (left + width > window.innerWidth - MARGIN) left = anchor.left - GAP - width;
    left = Math.max(MARGIN, Math.min(left, window.innerWidth - MARGIN - width));

    const top = Math.max(
      MARGIN,
      Math.min(anchor.top + anchor.height / 2 - height / 2, window.innerHeight - MARGIN - height),
    );

    setPlacement({ left, top });
  }, [tip]);

  if (!tip || disabled || typeof document === "undefined") return null;
  const { data } = tip;

  return createPortal(
    <div
      ref={boxRef}
      role="tooltip"
      style={{
        left: placement?.left ?? 0,
        top: placement?.top ?? 0,
        maxWidth: MAX_WIDTH,
        opacity: placement ? 1 : 0,
      }}
      className="pointer-events-none fixed z-50 rounded-lg border border-border bg-surface/95 px-3 py-2 text-foreground shadow-xl backdrop-blur-sm transition-opacity duration-100"
    >
      {data.kind === "column" && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            {data.badges.map((b) => (
              <span
                key={b}
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${BADGE_CLASS[b] ?? "bg-surface-muted text-muted"}`}
              >
                {BADGE_LABEL[b] ?? b}
              </span>
            ))}
            <span className="font-mono text-[12.5px] font-semibold break-all">{data.name}</span>
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
            <span className="font-mono text-muted">{data.type}</span>
            <span className={data.notNull ? "font-medium text-danger" : "text-muted"}>
              {data.notNull ? "NOT NULL" : "Nullable"}
            </span>
            {data.autoIncrement && <span className="font-medium text-success">AUTO INCREMENT</span>}
          </div>

          {data.defaultValue && (
            <div className="mt-1 font-mono text-[11px] break-all text-muted">
              Default: <span className="text-foreground">{data.defaultValue}</span>
            </div>
          )}

          {data.fkTargets && data.fkTargets.length > 0 && (
            <div className="mt-1.5 space-y-0.5 border-t border-border pt-1.5 font-mono text-[11px]">
              {data.fkTargets.map((target, idx) => (
                <div key={idx} className="break-all text-primary">
                  → {target}
                </div>
              ))}
            </div>
          )}

          {data.comment && (
            <p className="mt-1.5 whitespace-pre-wrap border-t border-border pt-1.5 text-[11.5px] leading-snug text-foreground/90">
              {data.comment}
            </p>
          )}
        </>
      )}

      {data.kind === "table" && (
        <>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[12.5px] font-semibold break-all">{data.name}</span>
            {data.tableKind && (
              <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted">
                {data.tableKind}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center gap-3 text-[11px] text-muted">
            {data.columnCount !== undefined && (
              <span>
                {data.columnCount} column{data.columnCount === 1 ? "" : "s"}
              </span>
            )}
            {data.fkCount !== undefined && data.fkCount > 0 && (
              <span>
                {data.fkCount} FK{data.fkCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
          {data.comment && (
            <p className="mt-1.5 whitespace-pre-wrap border-t border-border pt-1.5 text-[11.5px] leading-snug text-foreground/90">
              {data.comment}
            </p>
          )}
        </>
      )}

      {data.kind === "relation" && (
        <>
          <div className="flex items-center justify-between gap-3">
            <span className="font-mono text-[11.5px] font-semibold break-all">{data.name}</span>
            <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary">
              {data.cardinality}
            </span>
          </div>
          <div className="mt-1 font-mono text-[11px] break-all text-muted">
            <span className="text-foreground">{data.from}</span> →{" "}
            <span className="text-foreground">{data.to}</span>
          </div>
          {data.actions && <div className="mt-1 text-[10.5px] text-muted">{data.actions}</div>}
        </>
      )}
    </div>,
    document.body,
  );
}
