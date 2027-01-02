import { BarChart3, Download, LineChart, PieChart, TrendingUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api, type ColumnMeta, type DbValue } from "../../lib/bindings";
import { errorText, formatDbValue } from "../../lib/format";
import { useUiStore } from "../../stores/useUiStore";
import { Badge, Button, Select } from "../ui/primitives";

type ChartKind = "bar" | "line" | "area" | "pie";

const SERIES_COLORS = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#84cc16",
];

function toNumber(v: DbValue | undefined): number | null {
  if (!v || v.type === "null") return null;
  if (v.type === "int64" || v.type === "float64") {
    const n = Number(v.value);
    return Number.isFinite(n) ? n : null;
  }
  if (v.type === "decimal" || v.type === "text") {
    const n = Number(v.value);
    return Number.isFinite(n) && v.value.trim() !== "" ? n : null;
  }
  return null;
}

function isNumericColumn(col: ColumnMeta, rows: DbValue[][], colIdx: number): boolean {
  const t = col.dataType.toLowerCase();
  if (
    /int|float|double|real|dec|num|money|serial|bigint|smallint|tinyint|number/.test(t)
  ) {
    return true;
  }
  let numeric = 0;
  let nonNull = 0;
  for (let i = 0; i < Math.min(rows.length, 30); i += 1) {
    const v = rows[i]?.[colIdx];
    if (!v || v.type === "null") continue;
    nonNull += 1;
    if (toNumber(v) !== null) numeric += 1;
  }
  return nonNull > 0 && numeric === nonNull;
}

function formatAxisTick(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2);
}

interface QuickChartViewProps {
  columns: ColumnMeta[];
  rows: DbValue[][];
  title?: string;
}

export function QuickChartView({ columns, rows, title = "chart" }: QuickChartViewProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const svgRef = useRef<SVGSVGElement>(null);

  const numericColNames = useMemo(
    () =>
      columns
        .map((c, idx) => ({ name: c.name, ok: isNumericColumn(c, rows, idx) }))
        .filter((x) => x.ok)
        .map((x) => x.name),
    [columns, rows],
  );

  const defaultX = useMemo(() => {
    const nonNum = columns.find((c) => !numericColNames.includes(c.name));
    return nonNum?.name ?? columns[0]?.name ?? "";
  }, [columns, numericColNames]);

  const [chartKind, setChartKind] = useState<ChartKind>("bar");
  const [xCol, setXCol] = useState<string>("");
  const [yCols, setYCols] = useState<string[]>([]);
  const [maxPoints, setMaxPoints] = useState<number>(50);
  const [hoverInfo, setHoverInfo] = useState<{ label: string; series: string; value: number } | null>(
    null,
  );

  const effectiveX = xCol && columns.some((c) => c.name === xCol) ? xCol : defaultX;
  const effectiveY = useMemo(() => {
    const valid = yCols.filter((y) => columns.some((c) => c.name === y));
    if (valid.length > 0) return valid;
    const fallback = numericColNames.find((n) => n !== effectiveX) ?? numericColNames[0];
    return fallback ? [fallback] : [];
  }, [yCols, columns, numericColNames, effectiveX]);

  const chartData = useMemo(() => {
    const xIdx = columns.findIndex((c) => c.name === effectiveX);
    const yIndices = effectiveY
      .map((name) => ({ name, idx: columns.findIndex((c) => c.name === name) }))
      .filter((x) => x.idx >= 0);
    if (xIdx < 0 || yIndices.length === 0) return { points: [], minVal: 0, maxVal: 0, series: [] };

    const slice = rows.slice(0, maxPoints);
    const points = slice.map((r, idx) => {
      const rawX = r[xIdx];
      const label = !rawX || rawX.type === "null" ? `#${idx + 1}` : formatDbValue(rawX);
      const values = yIndices.map((y) => toNumber(r[y.idx]) ?? 0);
      return { label, values };
    });

    let minVal = 0;
    let maxVal = 0;
    for (const pt of points) {
      for (const v of pt.values) {
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }
    if (minVal === maxVal) maxVal = minVal + 1;
    return { points, minVal, maxVal, series: yIndices.map((y) => y.name) };
  }, [columns, rows, effectiveX, effectiveY, maxPoints]);

  const handleExportSvg = async () => {
    if (!svgRef.current) return;
    const chosen = await api.pickSaveFile(
      `${title.replace(/[^\w.-]+/g, "_")}.svg`,
      "SVG Image",
      ["svg"],
    );
    if (!chosen) return;
    try {
      const clone = svgRef.current.cloneNode(true) as SVGSVGElement;
      const rootStyle = getComputedStyle(document.documentElement);
      const bg = rootStyle.getPropertyValue("--background").trim() || "#ffffff";
      const fg = rootStyle.getPropertyValue("--foreground").trim() || "#0f172a";
      const muted = rootStyle.getPropertyValue("--muted").trim() || "#64748b";
      const fontFamily =
        rootStyle.getPropertyValue("--font-sans").trim() ||
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, "Helvetica Neue", Arial, sans-serif';
      clone.setAttribute("style", `background:${bg};color:${fg};font-family:${fontFamily};`);
      for (const el of clone.querySelectorAll<SVGElement>("[class]")) {
        const cls = el.getAttribute("class") ?? "";
        if (cls.includes("fill-muted")) el.setAttribute("fill", muted);
        else if (cls.includes("fill-foreground")) el.setAttribute("fill", fg);
      }
      for (const el of clone.querySelectorAll<SVGElement>("[stroke]")) {
        const stroke = el.getAttribute("stroke") ?? "";
        if (stroke === "var(--background)") el.setAttribute("stroke", bg);
        else if (stroke === "currentColor") el.setAttribute("stroke", fg);
      }
      const serializer = new XMLSerializer();
      const markup = serializer.serializeToString(clone);
      await api.writeExportFile(chosen, markup, false);
      pushToast({ kind: "success", title: "Exported chart SVG", detail: chosen });
    } catch (err) {
      pushToast({ kind: "error", title: "SVG export failed", detail: errorText(err) });
    }
  };

  if (columns.length === 0 || rows.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted">
        Run a query returning rows to visualize data.
      </div>
    );
  }

  if (numericColNames.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 p-4 text-center text-xs text-muted">
        <span>No numeric columns detected in this result set.</span>
        <span className="text-[11px] opacity-80">
          Add an aggregate or numeric column (e.g. COUNT, SUM, amount) to plot charts.
        </span>
      </div>
    );
  }

  const width = 760;
  const height = 340;
  const padLeft = 62;
  const padRight = 24;
  const padTop = 20;
  const padBottom = 64;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const { points, minVal, maxVal, series } = chartData;
  const range = maxVal - minVal || 1;
  const yToPx = (val: number) => padTop + plotH - ((val - minVal) / range) * plotH;
  const zeroY = yToPx(0);

  return (
    <div className="flex h-full flex-col bg-background text-xs">
      {/* Chart Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface/60 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded border border-border bg-background p-0.5">
            {(
              [
                { id: "bar", label: "Bar", icon: BarChart3 },
                { id: "line", label: "Line", icon: LineChart },
                { id: "area", label: "Area", icon: TrendingUp },
                { id: "pie", label: "Pie", icon: PieChart },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setChartKind(id)}
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  chartKind === id
                    ? "bg-primary text-primary-foreground"
                    : "text-muted hover:bg-surface-muted hover:text-foreground"
                }`}
              >
                <Icon className="h-3 w-3" />
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <span className="text-[11px] text-muted">X:</span>
            <Select
              size="xs"
              className="w-32"
              value={effectiveX}
              onValueChange={setXCol}
              options={columns.map((c) => ({ value: c.name, label: c.name }))}
            />
          </div>

          <div className="flex max-h-16 flex-wrap items-center gap-1 overflow-y-auto">
            <span className="text-[11px] text-muted">Y:</span>
            {numericColNames.map((colName, i) => {
              const active = effectiveY.includes(colName);
              const color = SERIES_COLORS[i % SERIES_COLORS.length];
              return (
                <button
                  key={colName}
                  type="button"
                  onClick={() => {
                    if (chartKind === "pie") {
                      setYCols([colName]);
                      return;
                    }
                    setYCols((prev) => {
                      const base = prev.length > 0 ? prev : effectiveY;
                      if (base.includes(colName)) {
                        const next = base.filter((x) => x !== colName);
                        return next.length > 0 ? next : base;
                      }
                      return [...base, colName];
                    });
                  }}
                  className={`flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${
                    active
                      ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                      : "border-border text-muted hover:text-foreground"
                  }`}
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: active ? color : "currentColor", opacity: active ? 1 : 0.35 }}
                  />
                  {colName}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Select
            size="xs"
            className="w-24"
            value={String(maxPoints)}
            onValueChange={(v) => setMaxPoints(Number(v))}
            options={[20, 50, 100, 200].map((n) => ({ value: String(n), label: `Top ${n}` }))}
          />
          {rows.length > maxPoints && (
            <Badge variant="default">
              Showing {maxPoints}/{rows.length}
            </Badge>
          )}
          <Button variant="outline" size="xs" onClick={() => void handleExportSvg()}>
            <Download className="h-3 w-3" />
            Export SVG
          </Button>
        </div>
      </div>

      {/* Hover readout */}
      <div className="flex h-6 items-center justify-between border-b border-border/50 px-3 text-[11px] text-muted">
        <div className="flex items-center gap-3">
          {series.map((sName, si) => (
            <span key={sName} className="inline-flex items-center gap-1">
              <span
                className="h-2 w-2 rounded-sm"
                style={{ backgroundColor: SERIES_COLORS[si % SERIES_COLORS.length] }}
              />
              <span className="text-foreground">{sName}</span>
            </span>
          ))}
        </div>
        {hoverInfo && (
          <span className="text-foreground">
            {hoverInfo.label} · {hoverInfo.series}:{" "}
            <strong>{hoverInfo.value.toLocaleString()}</strong>
          </span>
        )}
      </div>

      {/* SVG Canvas */}
      <div className="min-h-0 flex-1 overflow-auto p-3 flex items-center justify-center">
        {chartKind === "pie" ? (
          (() => {
            const slices = points
              .map((p, i) => ({
                label: p.label,
                value: Math.max(0, p.values[0] ?? 0),
                color: SERIES_COLORS[i % SERIES_COLORS.length],
              }))
              .filter((s) => s.value > 0)
              .slice(0, 16);
            const total = slices.reduce((acc, s) => acc + s.value, 0);
            if (total <= 0) {
              return <div className="text-muted">Pie chart requires positive values.</div>;
            }
            const cx = 190;
            const cy = 165;
            const r = 125;
            let angle = -Math.PI / 2;
            return (
              <svg
                ref={svgRef}
                xmlns="http://www.w3.org/2000/svg"
                viewBox={`0 0 ${width} ${height}`}
                className="h-full max-h-[380px] w-full max-w-[780px]"
              >
                {slices.map((sl, i) => {
                  const sweep = (sl.value / total) * Math.PI * 2;
                  const x1 = cx + r * Math.cos(angle);
                  const y1 = cy + r * Math.sin(angle);
                  angle += sweep;
                  const x2 = cx + r * Math.cos(angle);
                  const y2 = cy + r * Math.sin(angle);
                  const largeArc = sweep > Math.PI ? 1 : 0;
                  const d =
                    slices.length === 1
                      ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
                      : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;
                  return (
                    <path
                      key={i}
                      d={d}
                      fill={sl.color}
                      stroke="var(--background)"
                      strokeWidth={1.5}
                      onMouseEnter={() =>
                        setHoverInfo({
                          label: sl.label,
                          series: series[0] ?? "value",
                          value: sl.value,
                        })
                      }
                      onMouseLeave={() => setHoverInfo(null)}
                      className="cursor-pointer transition-opacity hover:opacity-85"
                    />
                  );
                })}
                {/* Legend */}
                {slices.map((sl, i) => {
                  const pct = ((sl.value / total) * 100).toFixed(1);
                  const ly = 32 + i * 19;
                  return (
                    <g key={i} transform={`translate(360, ${ly})`}>
                      <rect width={10} height={10} rx={2} fill={sl.color} />
                      <text
                        x={16}
                        y={9}
                        fontSize={11}
                        fill="currentColor"
                        className="fill-foreground"
                      >
                        {sl.label.slice(0, 26)} ({pct}% · {sl.value.toLocaleString()})
                      </text>
                    </g>
                  );
                })}
              </svg>
            );
          })()
        ) : (
          <svg
            ref={svgRef}
            xmlns="http://www.w3.org/2000/svg"
            viewBox={`0 0 ${width} ${height}`}
            className="h-full max-h-[380px] w-full max-w-[820px]"
          >
            {/* Horizontal grid lines + Y ticks */}
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const v = minVal + range * t;
              const py = yToPx(v);
              return (
                <g key={t}>
                  <line
                    x1={padLeft}
                    y1={py}
                    x2={width - padRight}
                    y2={py}
                    stroke="currentColor"
                    strokeOpacity={0.12}
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padLeft - 8}
                    y={py + 4}
                    textAnchor="end"
                    fontSize={10}
                    className="fill-muted"
                  >
                    {formatAxisTick(v)}
                  </text>
                </g>
              );
            })}

            {/* Axes */}
            <line
              x1={padLeft}
              y1={padTop}
              x2={padLeft}
              y2={padTop + plotH}
              stroke="currentColor"
              strokeOpacity={0.25}
            />
            <line
              x1={padLeft}
              y1={zeroY}
              x2={width - padRight}
              y2={zeroY}
              stroke="currentColor"
              strokeOpacity={0.35}
            />

            {/* Bar Chart */}
            {chartKind === "bar" &&
              points.map((pt, pi) => {
                const slotW = plotW / Math.max(1, points.length);
                const groupW = Math.max(4, slotW * 0.76);
                const barW = Math.max(2, groupW / Math.max(1, series.length));
                const groupStart = padLeft + pi * slotW + (slotW - groupW) / 2;
                return (
                  <g key={pi}>
                    {pt.values.map((v, si) => {
                      const vy = yToPx(v);
                      const yTop = Math.min(vy, zeroY);
                      const h = Math.max(1, Math.abs(zeroY - vy));
                      return (
                        <rect
                          key={si}
                          x={groupStart + si * barW}
                          y={yTop}
                          width={Math.max(1.5, barW - 1)}
                          height={h}
                          rx={1.5}
                          fill={SERIES_COLORS[si % SERIES_COLORS.length]}
                          onMouseEnter={() =>
                            setHoverInfo({ label: pt.label, series: series[si], value: v })
                          }
                          onMouseLeave={() => setHoverInfo(null)}
                          className="cursor-pointer transition-opacity hover:opacity-80"
                        />
                      );
                    })}
                  </g>
                );
              })}

            {/* Line / Area Chart */}
            {(chartKind === "line" || chartKind === "area") &&
              series.map((sName, si) => {
                const color = SERIES_COLORS[si % SERIES_COLORS.length];
                const coords = points.map((pt, pi) => {
                  const x =
                    points.length === 1
                      ? padLeft + plotW / 2
                      : padLeft + (pi / (points.length - 1)) * plotW;
                  const y = yToPx(pt.values[si] ?? 0);
                  return { x, y, label: pt.label, value: pt.values[si] ?? 0 };
                });
                const linePath = coords
                  .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x} ${c.y}`)
                  .join(" ");
                const areaPath =
                  coords.length > 0
                    ? `${linePath} L ${coords[coords.length - 1].x} ${zeroY} L ${coords[0].x} ${zeroY} Z`
                    : "";
                return (
                  <g key={sName}>
                    {chartKind === "area" && areaPath && (
                      <path d={areaPath} fill={color} fillOpacity={0.18} />
                    )}
                    {linePath && (
                      <path
                        d={linePath}
                        fill="none"
                        stroke={color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                      />
                    )}
                    {coords.map((c, ci) => (
                      <circle
                        key={ci}
                        cx={c.x}
                        cy={c.y}
                        r={3.2}
                        fill={color}
                        onMouseEnter={() =>
                          setHoverInfo({ label: c.label, series: sName, value: c.value })
                        }
                        onMouseLeave={() => setHoverInfo(null)}
                        className="cursor-pointer"
                      />
                    ))}
                  </g>
                );
              })}

            {/* X-axis labels (thin out automatically so they don't overlap) */}
            {points.map((pt, pi) => {
              const step = Math.max(1, Math.ceil(points.length / 12));
              if (pi % step !== 0 && pi !== points.length - 1) return null;
              const x =
                chartKind === "bar"
                  ? padLeft + (pi + 0.5) * (plotW / Math.max(1, points.length))
                  : points.length === 1
                    ? padLeft + plotW / 2
                    : padLeft + (pi / (points.length - 1)) * plotW;
              return (
                <text
                  key={pi}
                  x={x}
                  y={padTop + plotH + 16}
                  textAnchor="end"
                  transform={`rotate(-28 ${x} ${padTop + plotH + 16})`}
                  fontSize={10}
                  className="fill-muted"
                >
                  {pt.label.slice(0, 16)}
                </text>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}
