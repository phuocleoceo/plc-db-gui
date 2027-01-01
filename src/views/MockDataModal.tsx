import { FileCode2, Loader2, Play, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, ModalDialog, Select, Switch } from "../components/ui/primitives";
import { api, type ColumnDef, type DatabaseEngine, type TableStructure } from "../lib/bindings";
import { errorText, formatDbValue } from "../lib/format";
import { quoteIdent, quoteTable } from "../lib/sqlHelpers";
import { useAuditStore } from "../stores/useAuditStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

const FIRST_NAMES = ["Alice", "Bob", "Charlie", "Diana", "Ethan", "Fiona", "Grace", "Henry", "Ivy", "Liam"];
const LAST_NAMES = ["Nguyen", "Tran", "Smith", "Johnson", "Lee", "Brown", "Taylor", "Wilson", "Pham", "Clark"];
const STATUSES = ["active", "pending", "completed", "archived"];
const CITIES = ["Hanoi", "Ho Chi Minh", "Da Nang", "Singapore", "Tokyo", "London", "Seattle"];

function fakeUuid(seed: number): string {
  const hex = (n: number, len: number) =>
    Math.abs((n * 2654435761) >>> 0)
      .toString(16)
      .padStart(len, "0")
      .slice(0, len);
  return `${hex(seed + 1, 8)}-${hex(seed + 2, 4)}-4${hex(seed + 3, 3)}-a${hex(seed + 4, 3)}-${hex(seed + 5, 12)}`;
}

function generateColumnSqlValue(
  col: ColumnDef,
  rowNum: number,
  engine: DatabaseEngine,
  fkPool?: string[],
): string {
  if (fkPool && fkPool.length > 0) {
    return fkPool[rowNum % fkPool.length];
  }
  const name = col.name.toLowerCase();
  const dtype = col.dataType.toLowerCase();

  const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

  if (dtype.includes("bool") || dtype === "bit" || dtype === "tinyint(1)") {
    const b = rowNum % 2 === 0;
    if (engine === "mssql" || engine === "sqlite" || engine === "oracle") return b ? "1" : "0";
    return b ? "TRUE" : "FALSE";
  }
  if (dtype.includes("uuid") || name === "uuid" || name.endsWith("_uuid")) {
    return quote(fakeUuid(rowNum + Date.now() % 10000));
  }
  if (dtype.includes("json")) {
    return quote(JSON.stringify({ index: rowNum, sample: true }));
  }
  if (dtype === "date") {
    const day = String((rowNum % 28) + 1).padStart(2, "0");
    const month = String((rowNum % 12) + 1).padStart(2, "0");
    return engine === "oracle" ? `DATE '2026-${month}-${day}'` : quote(`2026-${month}-${day}`);
  }
  if (dtype.includes("timestamp") || dtype.includes("datetime")) {
    const day = String((rowNum % 28) + 1).padStart(2, "0");
    const hour = String(rowNum % 24).padStart(2, "0");
    const ts = `2026-06-${day} ${hour}:15:00`;
    return engine === "oracle" ? `TIMESTAMP '${ts}'` : quote(ts);
  }
  if (dtype.includes("int") || dtype.includes("serial")) {
    if (name.includes("age")) return String(18 + (rowNum % 50));
    if (name.includes("qty") || name.includes("count")) return String(1 + (rowNum % 20));
    return String(1000 + rowNum);
  }
  if (
    dtype.includes("num") ||
    dtype.includes("dec") ||
    dtype.includes("float") ||
    dtype.includes("double") ||
    dtype.includes("real")
  ) {
    return ((rowNum * 13.75) % 999.99 + 1.25).toFixed(2);
  }

  // Text / Varchar semantic generators
  const fn = FIRST_NAMES[rowNum % FIRST_NAMES.length];
  const ln = LAST_NAMES[(rowNum * 3) % LAST_NAMES.length];
  if (name.includes("email")) return quote(`${fn.toLowerCase()}.${ln.toLowerCase()}${rowNum}@example.com`);
  if (name.includes("phone") || name.includes("tel")) return quote(`+8490${String(100000 + rowNum).slice(-6)}`);
  if (name.includes("url") || name.includes("website")) return quote(`https://example.com/item/${rowNum}`);
  if (name.includes("city")) return quote(CITIES[rowNum % CITIES.length]);
  if (name.includes("status") || name.includes("state")) return quote(STATUSES[rowNum % STATUSES.length]);
  if (name.includes("first_name")) return quote(fn);
  if (name.includes("last_name")) return quote(ln);
  if (name.includes("name") || name.includes("title")) return quote(`${fn} ${ln} #${rowNum}`);
  return quote(`${col.name}_${rowNum}`);
}

export function MockDataModal() {
  const target = useUiStore((s) => s.mockDataTarget);
  const close = useUiStore((s) => s.closeMockDataModal);
  const pushToast = useUiStore((s) => s.pushToast);
  const recordAudit = useAuditStore((s) => s.record);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);

  const session = useConnectionStore((s) =>
    target ? s.activeSessions[target.sessionId] : undefined,
  );

  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [rowCount, setRowCount] = useState(50);
  const [respectFks, setRespectFks] = useState(true);
  const [includeAutoInc, setIncludeAutoInc] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setError(null);
    setStructure(null);
    void api
      .getTableStructure(target.sessionId, target.schema, target.table)
      .then(setStructure)
      .catch((err) => setError(errorText(err)));
  }, [target]);

  if (!target) return null;

  const engine: DatabaseEngine = session?.engine ?? "postgres";
  const isProd = session?.environment === "prod";

  const buildInsertStatements = async (): Promise<string[]> => {
    if (!structure) return [];
    const cols = structure.columns.filter((c) => includeAutoInc || !c.isAutoIncrement);
    if (cols.length === 0) return [];

    // Optionally sample real FK parent values so inserts satisfy FK constraints
    const fkPools = new Map<string, string[]>();
    if (respectFks && structure.foreignKeys.length > 0) {
      for (const fk of structure.foreignKeys) {
        const localCol = fk.columns[0];
        const refCol = fk.refColumns[0];
        if (!localCol || !refCol) continue;
        try {
          const page = await api.queryTablePage(target.sessionId, `mock-fk-${Date.now()}`, {
            schema: fk.refSchema ?? target.schema,
            table: fk.refTable,
            limit: 50,
            offset: 0,
            sorts: [],
            filters: [],
            includeTotalCount: false,
            countMode: "none",
          });
          const refIdx = page.columns.findIndex((c) => c.name === refCol);
          if (refIdx >= 0) {
            const vals = page.rows
              .map((r) => r[refIdx])
              .filter((v) => v && v.type !== "null")
              .map((v) =>
                v.type === "int64" || v.type === "decimal" || v.type === "float64"
                  ? String(v.value)
                  : `'${formatDbValue(v).replace(/'/g, "''")}'`,
              );
            if (vals.length > 0) fkPools.set(localCol, vals);
          }
        } catch {
          // fallback to generated values
        }
      }
    }

    const qualified = quoteTable(engine, target.schema, target.table);
    const colList = cols.map((c) => quoteIdent(engine, c.name)).join(", ");
    const stmts: string[] = [];
    for (let i = 1; i <= rowCount; i += 1) {
      const vals = cols.map((c) => generateColumnSqlValue(c, i, engine, fkPools.get(c.name)));
      stmts.push(`INSERT INTO ${qualified} (${colList}) VALUES (${vals.join(", ")})`);
    }
    return stmts;
  };

  const handleOpenInQueryTab = async () => {
    setGenerating(true);
    try {
      const stmts = await buildInsertStatements();
      if (session) {
        openQueryTab({
          sessionId: session.sessionId,
          connectionId: session.connectionId,
          title: `Mock Data: ${target.table}`,
          sql: stmts.map((s) => `${s};`).join("\n"),
        });
      }
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleInsertNow = async () => {
    setGenerating(true);
    setError(null);
    try {
      const stmts = await buildInsertStatements();
      await api.applyDdlStatements(target.sessionId, stmts);
      recordAudit({
        connectionName: session?.connectionName ?? target.sessionId,
        environment: session?.environment ?? "dev",
        action: "DML",
        summary: `Generated ${stmts.length} mock row(s) into ${target.table}`,
        sqlPreview: stmts[0] ?? "",
        status: "success",
      });
      pushToast({
        kind: "success",
        title: `Inserted ${stmts.length} mock row(s) into ${target.table}`,
      });
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !generating) close();
      }}
      title={`Generate Mock Data — ${target.table}`}
      description="Synthesize realistic test rows based on column names, data types, and foreign keys."
      className="max-w-md"
    >
      <div className="space-y-3 text-xs">
        {isProd && (
          <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            Warning: this connection is tagged <strong>Production</strong>. Direct insert is
            disabled — use &ldquo;Open in Query Tab&rdquo; to inspect SQL instead.
          </div>
        )}

        <div className="space-y-1">
          <span className="block font-medium text-muted">Number of Rows</span>
          <Select
            aria-label="Number of rows"
            value={String(rowCount)}
            onValueChange={(v) => setRowCount(Number(v))}
            options={[10, 50, 100, 500, 1000].map((n) => ({
              value: String(n),
              label: `${n.toLocaleString()} rows`,
            }))}
          />
        </div>

        <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
          <span>Sample existing parent values for Foreign Keys</span>
          <Switch checked={respectFks} onCheckedChange={setRespectFks} />
        </div>

        <div className="flex items-center justify-between rounded border border-border bg-surface-muted/40 px-3 py-2">
          <span>Include auto-increment columns</span>
          <Switch checked={includeAutoInc} onCheckedChange={setIncludeAutoInc} />
        </div>

        {structure && (
          <div className="text-[11px] text-muted">
            Detected {structure.columns.length} column(s), {structure.foreignKeys.length} foreign
            key(s).
          </div>
        )}

        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button variant="ghost" onClick={close} disabled={generating}>
            Cancel
          </Button>
          <Button
            variant="outline"
            disabled={!structure || generating}
            onClick={() => void handleOpenInQueryTab()}
          >
            <FileCode2 className="h-3.5 w-3.5" /> Open SQL in Tab
          </Button>
          {!isProd && !session?.readOnly && (
            <Button
              variant="primary"
              disabled={!structure || generating}
              onClick={() => void handleInsertNow()}
            >
              {generating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <Play className="h-3 w-3" /> Insert Now
            </Button>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
