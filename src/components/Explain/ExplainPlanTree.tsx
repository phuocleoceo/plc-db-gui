import { AlertTriangle, ChevronDown, ChevronRight, Flame, Pin, PinOff } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge, Button } from "../ui/primitives";

export interface VisualPlanNode {
  id: string;
  operation: string;
  relation?: string | null;
  cost?: number | null;
  actualTimeMs?: number | null;
  rowsEstimate?: number | null;
  rowsActual?: number | null;
  filter?: string | null;
  warnings: string[];
  children: VisualPlanNode[];
}

interface PgPlanJson {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Total Cost"?: number;
  "Actual Total Time"?: number;
  "Plan Rows"?: number;
  "Actual Rows"?: number;
  Filter?: string;
  "Sort Method"?: string;
  Plans?: PgPlanJson[];
}

function buildWarnings(node: Omit<VisualPlanNode, "warnings" | "children">): string[] {
  const warnings: string[] = [];
  const op = node.operation.toLowerCase();
  if (op.includes("seq scan") || op.includes("full") || op.includes("scan table")) {
    warnings.push("Full Scan");
  }
  if (op.includes("sort") && node.filter?.toLowerCase().includes("disk")) {
    warnings.push("Disk Sort");
  }
  if (
    node.rowsEstimate != null &&
    node.rowsActual != null &&
    node.rowsEstimate > 0 &&
    (node.rowsActual / node.rowsEstimate > 10 || node.rowsEstimate / Math.max(1, node.rowsActual) > 10)
  ) {
    warnings.push("Row Est. Mismatch >10x");
  }
  return warnings;
}

function parsePgJsonNode(raw: PgPlanJson, path: string): VisualPlanNode {
  const base = {
    id: path,
    operation: raw["Node Type"] ?? "Plan Node",
    relation: raw["Relation Name"] ?? raw["Index Name"] ?? null,
    cost: typeof raw["Total Cost"] === "number" ? raw["Total Cost"] : null,
    actualTimeMs: typeof raw["Actual Total Time"] === "number" ? raw["Actual Total Time"] : null,
    rowsEstimate: typeof raw["Plan Rows"] === "number" ? raw["Plan Rows"] : null,
    rowsActual: typeof raw["Actual Rows"] === "number" ? raw["Actual Rows"] : null,
    filter: raw.Filter ?? raw["Sort Method"] ?? null,
  };
  return {
    ...base,
    warnings: buildWarnings(base),
    children: (raw.Plans ?? []).map((child, i) => parsePgJsonNode(child, `${path}.${i}`)),
  };
}

/** Parses PostgreSQL JSON/Text, MySQL JSON, SQLite EXPLAIN QUERY PLAN, or generic indented plans. */
export function parseVisualExplainPlan(rawPlan: string): VisualPlanNode[] {
  const trimmed = rawPlan.trim();
  if (!trimmed) return [];

  // 1. Try JSON (Postgres EXPLAIN (FORMAT JSON) or MySQL EXPLAIN FORMAT=JSON)
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object" && "Plan" in parsed[0]) {
        const root = (parsed[0] as { Plan: PgPlanJson }).Plan;
        return [parsePgJsonNode(root, "0")];
      }
      if (parsed && typeof parsed === "object" && "query_block" in parsed) {
        const qb = (parsed as { query_block: Record<string, unknown> }).query_block;
        const costInfo = qb.cost_info as { query_cost?: string } | undefined;
        const tableObj = qb.table as Record<string, unknown> | undefined;
        const children: VisualPlanNode[] = [];
        if (tableObj) {
          const base = {
            id: "0.0",
            operation: String(tableObj.access_type ?? "TABLE ACCESS"),
            relation: tableObj.table_name ? String(tableObj.table_name) : null,
            cost: null,
            actualTimeMs: null,
            rowsEstimate: typeof tableObj.rows_examined_per_scan === "number" ? tableObj.rows_examined_per_scan : null,
            rowsActual: null,
            filter: tableObj.attached_condition ? String(tableObj.attached_condition) : null,
          };
          children.push({ ...base, warnings: buildWarnings(base), children: [] });
        }
        return [
          {
            id: "0",
            operation: `Query Block #${String(qb.select_id ?? 1)}`,
            relation: null,
            cost: costInfo?.query_cost ? Number(costInfo.query_cost) : null,
            actualTimeMs: null,
            rowsEstimate: null,
            rowsActual: null,
            filter: null,
            warnings: [],
            children,
          },
        ];
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Indented text plan parser (Postgres text EXPLAIN, SQLite EXPLAIN QUERY PLAN, Oracle XPLAN)
  const lines = trimmed.split("\n").filter((l) => l.trim().length > 0);
  const roots: VisualPlanNode[] = [];
  const stack: { indent: number; node: VisualPlanNode }[] = [];

  lines.forEach((line, idx) => {
    const indent = line.search(/\S/);
    const clean = line.trim().replace(/^->\s*/, "");
    const costMatch = /cost=[\d.]+\.\.([\d.]+)\s+rows=(\d+)/i.exec(clean);
    const actualMatch = /actual time=[\d.]+\.\.([\d.]+)\s+rows=(\d+)/i.exec(clean);
    const relMatch = /\bon\s+([\w."`]+)/i.exec(clean) ?? /\b(?:SCAN|SEARCH)\s+([\w."`]+)/i.exec(clean);
    const op = clean.split("(")[0].trim();

    const base = {
      id: String(idx),
      operation: op || clean,
      relation: relMatch?.[1] ?? null,
      cost: costMatch ? Number(costMatch[1]) : null,
      actualTimeMs: actualMatch ? Number(actualMatch[1]) : null,
      rowsEstimate: costMatch ? Number(costMatch[2]) : null,
      rowsActual: actualMatch ? Number(actualMatch[2]) : null,
      filter: clean.startsWith("Filter:") ? clean : null,
    };
    const node: VisualPlanNode = { ...base, warnings: buildWarnings(base), children: [] };

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }
    stack.push({ indent, node });
  });

  return roots;
}

function maxMetric(nodes: VisualPlanNode[]): { maxCost: number; maxTime: number } {
  let maxCost = 0;
  let maxTime = 0;
  const walk = (n: VisualPlanNode) => {
    if (n.cost != null && n.cost > maxCost) maxCost = n.cost;
    if (n.actualTimeMs != null && n.actualTimeMs > maxTime) maxTime = n.actualTimeMs;
    n.children.forEach(walk);
  };
  nodes.forEach(walk);
  return { maxCost, maxTime };
}

function PlanNodeCard({
  node,
  depth,
  maxCost,
  maxTime,
}: {
  node: VisualPlanNode;
  depth: number;
  maxCost: number;
  maxTime: number;
}) {
  const [open, setOpen] = useState(true);
  const pct =
    maxTime > 0 && node.actualTimeMs != null
      ? Math.min(100, Math.round((node.actualTimeMs / maxTime) * 100))
      : maxCost > 0 && node.cost != null
        ? Math.min(100, Math.round((node.cost / maxCost) * 100))
        : 0;
  const isHotspot = pct >= 50 || node.warnings.length > 0;

  return (
    <div style={{ marginLeft: depth > 0 ? 16 : 0 }} className="mt-1">
      <div
        className={`rounded border px-2.5 py-1.5 text-xs ${
          isHotspot
            ? "border-amber-500/50 bg-amber-500/10"
            : "border-border bg-surface"
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {node.children.length > 0 ? (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              className="rounded p-0.5 text-muted hover:bg-surface-muted"
            >
              {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
          ) : (
            <span className="inline-block w-4" />
          )}
          {pct >= 70 && <Flame className="h-3.5 w-3.5 text-danger" />}
          <span className="font-semibold text-foreground">{node.operation}</span>
          {node.relation && (
            <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-primary">
              {node.relation}
            </span>
          )}
          {node.warnings.map((w) => (
            <Badge key={w} variant="staging">
              <AlertTriangle className="mr-0.5 inline h-2.5 w-2.5" />
              {w}
            </Badge>
          ))}
          <div className="ml-auto flex items-center gap-3 tabular-nums text-[11px] text-muted">
            {node.cost != null && <span>cost: {node.cost.toFixed(1)}</span>}
            {node.actualTimeMs != null && <span>time: {node.actualTimeMs.toFixed(2)}ms</span>}
            {node.rowsEstimate != null && (
              <span>
                rows: {node.rowsActual != null ? `${node.rowsActual} / est ${node.rowsEstimate}` : node.rowsEstimate}
              </span>
            )}
          </div>
        </div>
        {pct > 0 && (
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-border/60">
            <div
              style={{ width: `${pct}%` }}
              className={`h-full ${pct >= 70 ? "bg-danger" : pct >= 35 ? "bg-amber-500" : "bg-primary"}`}
            />
          </div>
        )}
        {node.filter && (
          <div className="mt-1 truncate text-[10px] text-muted" title={node.filter}>
            {node.filter}
          </div>
        )}
      </div>
      {open &&
        node.children.map((child) => (
          <PlanNodeCard
            key={child.id}
            node={child}
            depth={depth + 1}
            maxCost={maxCost}
            maxTime={maxTime}
          />
        ))}
    </div>
  );
}

export function ExplainPlanTree({ planText }: { planText: string }) {
  const [pinnedPlan, setPinnedPlan] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  const nodes = useMemo(() => parseVisualExplainPlan(planText), [planText]);
  const pinnedNodes = useMemo(
    () => (pinnedPlan ? parseVisualExplainPlan(pinnedPlan) : []),
    [pinnedPlan],
  );
  const { maxCost, maxTime } = useMemo(() => maxMetric(nodes), [nodes]);
  const pinnedMetrics = useMemo(() => maxMetric(pinnedNodes), [pinnedNodes]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">Visual Execution Plan</span>
          {maxCost > 0 && <Badge variant="default">Total Cost: {maxCost.toFixed(1)}</Badge>}
          {maxTime > 0 && <Badge variant="dev">Total Time: {maxTime.toFixed(2)}ms</Badge>}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setPinnedPlan((prev) => (prev ? null : planText))}
          >
            {pinnedPlan ? (
              <>
                <PinOff className="h-3 w-3" /> Unpin Baseline
              </>
            ) : (
              <>
                <Pin className="h-3 w-3" /> Pin Plan (Before/After)
              </>
            )}
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setShowRaw((s) => !s)}>
            {showRaw ? "Tree View" : "Raw Plan"}
          </Button>
        </div>
      </div>

      <div className={`min-h-0 flex-1 overflow-auto p-3 ${pinnedPlan ? "grid grid-cols-2 gap-3" : ""}`}>
        {showRaw ? (
          <pre className="whitespace-pre-wrap text-[11px] text-foreground">{planText}</pre>
        ) : (
          <div>
            {pinnedPlan && (
              <div className="mb-1.5 text-[11px] font-semibold text-primary">
                Current Plan (Cost: {maxCost.toFixed(1)})
              </div>
            )}
            {nodes.map((n) => (
              <PlanNodeCard key={n.id} node={n} depth={0} maxCost={maxCost} maxTime={maxTime} />
            ))}
          </div>
        )}
        {pinnedPlan && (
          <div className="border-l border-border pl-3">
            <div className="mb-1.5 text-[11px] font-semibold text-muted">
              Pinned Baseline (Cost: {pinnedMetrics.maxCost.toFixed(1)})
            </div>
            {pinnedNodes.map((n) => (
              <PlanNodeCard
                key={n.id}
                node={n}
                depth={0}
                maxCost={pinnedMetrics.maxCost}
                maxTime={pinnedMetrics.maxTime}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
