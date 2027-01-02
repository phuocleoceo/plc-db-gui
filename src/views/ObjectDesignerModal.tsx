import { Check, Code2, Copy, Loader2, Play, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Input, ModalDialog, Select, Textarea } from "../components/ui/primitives";
import { api, type DatabaseEngine } from "../lib/bindings";
import { errorText, quoteIdent } from "../lib/format";
import { useAuditStore } from "../stores/useAuditStore";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useSchemaStore } from "../stores/useSchemaStore";
import { useUiStore, type ObjectDesignerKind } from "../stores/useUiStore";
import { useWorkspaceStore } from "../stores/useWorkspaceStore";

function qualify(schema: string | null | undefined, name: string, engine: DatabaseEngine): string {
  const n = quoteIdent(name.trim() || "new_object", engine);
  return schema?.trim() ? `${quoteIdent(schema.trim(), engine)}.${n}` : n;
}

export function ObjectDesignerModal() {
  const target = useUiStore((s) => s.objectDesignerTarget);
  const close = useUiStore((s) => s.closeObjectDesignerModal);
  const pushToast = useUiStore((s) => s.pushToast);

  const sessions = useConnectionStore((s) => s.activeSessions);
  const connections = useConnectionStore((s) => s.connections);
  const schemaMeta = useSchemaStore((s) => (target ? s.bySession[target.sessionId] : undefined));
  const loadSessionMetadata = useSchemaStore((s) => s.loadSessionMetadata);
  const openQueryTab = useWorkspaceStore((s) => s.openQueryTab);

  const session = target ? sessions[target.sessionId] : undefined;
  const conn = session ? connections.find((c) => c.id === session.connectionId) : undefined;
  const connectionId = session?.connectionId ?? conn?.id ?? "";
  const engine: DatabaseEngine = session?.engine ?? conn?.engine ?? "postgres";
  const environment = session?.environment ?? conn?.environment ?? "dev";
  const readOnly = session?.readOnly ?? conn?.readOnly ?? false;
  const connName = session?.connectionName ?? conn?.name ?? "Connection";

  const [kind, setKind] = useState<ObjectDesignerKind>("view");
  const [schema, setSchema] = useState<string>("");
  const [name, setName] = useState<string>("v_new_view");

  // View / Materialized View
  const [viewSelectSql, setViewSelectSql] = useState("SELECT *\nFROM your_table\nWHERE active = true");
  const [orReplace, setOrReplace] = useState(true);

  // Trigger
  const [triggerTable, setTriggerTable] = useState("");
  const [triggerTiming, setTriggerTiming] = useState<"BEFORE" | "AFTER">("BEFORE");
  const [triggerEvent, setTriggerEvent] = useState<"INSERT" | "UPDATE" | "DELETE">("UPDATE");
  const [triggerBody, setTriggerBody] = useState("NEW.updated_at = CURRENT_TIMESTAMP;\nRETURN NEW;");

  // Function / Procedure
  const [routineKind, setRoutineKind] = useState<"FUNCTION" | "PROCEDURE">("FUNCTION");
  const [routineParams, setRoutineParams] = useState("p_id BIGINT");
  const [routineReturnType, setRoutineReturnType] = useState("INTEGER");
  const [routineBody, setRoutineBody] = useState("SELECT COUNT(*) FROM your_table WHERE id = p_id;");

  // Sequence
  const [seqStart, setSeqStart] = useState("1");
  const [seqIncrement, setSeqIncrement] = useState("1");
  const [seqCycle, setSeqCycle] = useState(false);

  // Enum (Postgres)
  const [enumValues, setEnumValues] = useState("pending, active, archived");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const tablesInSchema = useMemo(() => {
    if (!schemaMeta) return [];
    const key = schema || schemaMeta.schemas[0]?.name || "";
    const list = schemaMeta.tablesBySchema[key] ?? Object.values(schemaMeta.tablesBySchema).flat();
    return list.filter((t) => t.kind === "table").map((t) => t.name);
  }, [schemaMeta, schema]);

  useEffect(() => {
    if (!target) return;
    const initKind = target.initialKind ?? "view";
    setKind(initKind);
    setSchema(target.schema ?? "");
    setName(
      initKind === "view"
        ? "v_new_view"
        : initKind === "materializedView"
          ? "mv_new_summary"
          : initKind === "trigger"
            ? "trg_before_update"
            : initKind === "function"
              ? "fn_new_routine"
              : initKind === "sequence"
                ? "seq_new_id"
                : "status_enum",
    );
    setError(null);
  }, [target]);

  useEffect(() => {
    if (!triggerTable && tablesInSchema.length > 0) {
      setTriggerTable(tablesInSchema[0]);
    }
  }, [tablesInSchema, triggerTable]);

  const generatedSql = useMemo(() => {
    const qName = qualify(schema, name, engine);
    if (kind === "view") {
      const replaceClause =
        orReplace && engine !== "sqlite" && engine !== "mssql" ? "OR REPLACE " : "";
      const stmt =
        orReplace && engine === "mssql"
          ? `CREATE OR ALTER VIEW ${qName} AS\n${viewSelectSql.trim().replace(/;+$/, "")};`
          : `CREATE ${replaceClause}VIEW ${qName} AS\n${viewSelectSql.trim().replace(/;+$/, "")};`;
      return stmt;
    }
    if (kind === "materializedView") {
      return `CREATE MATERIALIZED VIEW ${qName} AS\n${viewSelectSql.trim().replace(/;+$/, "")};`;
    }
    if (kind === "sequence") {
      const start = Math.max(1, Number(seqStart) || 1);
      const inc = Number(seqIncrement) || 1;
      return `CREATE SEQUENCE ${qName}\n  START WITH ${start}\n  INCREMENT BY ${inc}\n  ${seqCycle ? "CYCLE" : "NO CYCLE"};`;
    }
    if (kind === "enum") {
      const vals = enumValues
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => `'${v.replaceAll("'", "''")}'`)
        .join(", ");
      return `CREATE TYPE ${qName} AS ENUM (${vals || "'value1', 'value2'"});`;
    }
    if (kind === "trigger") {
      const qTable = qualify(schema, triggerTable || "your_table", engine);
      if (engine === "postgres") {
        const fnName = qualify(schema, `${name.trim() || "trg"}_fn`, engine);
        return [
          `CREATE OR REPLACE FUNCTION ${fnName}()`,
          `RETURNS TRIGGER AS $$`,
          `BEGIN`,
          `  ${triggerBody.trim()}`,
          `END;`,
          `$$ LANGUAGE plpgsql;`,
          ``,
          `CREATE TRIGGER ${quoteIdent(name.trim() || "trg_new", engine)}`,
          `  ${triggerTiming} ${triggerEvent} ON ${qTable}`,
          `  FOR EACH ROW`,
          `  EXECUTE FUNCTION ${fnName}();`,
        ].join("\n");
      }
      if (engine === "sqlite") {
        return [
          `CREATE TRIGGER ${qName}`,
          `  ${triggerTiming} ${triggerEvent} ON ${qTable}`,
          `  FOR EACH ROW`,
          `BEGIN`,
          `  ${triggerBody.trim()}`,
          `END;`,
        ].join("\n");
      }
      if (engine === "mssql") {
        const mssqlTiming = triggerTiming === "BEFORE" ? "INSTEAD OF" : "AFTER";
        return [
          `CREATE OR ALTER TRIGGER ${qName}`,
          `ON ${qTable}`,
          `${mssqlTiming} ${triggerEvent}`,
          `AS`,
          `BEGIN`,
          `  SET NOCOUNT ON;`,
          `  ${triggerBody.trim()}`,
          `END;`,
        ].join("\n");
      }
      if (engine === "oracle") {
        return [
          `CREATE OR REPLACE TRIGGER ${qName}`,
          `  ${triggerTiming} ${triggerEvent} ON ${qTable}`,
          `  FOR EACH ROW`,
          `BEGIN`,
          `  ${triggerBody.trim()}`,
          `END;`,
        ].join("\n");
      }
      return [
        `CREATE TRIGGER ${qName}`,
        `  ${triggerTiming} ${triggerEvent} ON ${qTable}`,
        `  FOR EACH ROW`,
        `BEGIN`,
        `  ${triggerBody.trim()}`,
        `END;`,
      ].join("\n");
    }

    // Function / Procedure
    if (engine === "postgres") {
      if (routineKind === "PROCEDURE") {
        return [
          `CREATE OR REPLACE PROCEDURE ${qName}(${routineParams.trim()})`,
          `LANGUAGE plpgsql AS $$`,
          `BEGIN`,
          `  ${routineBody.trim()}`,
          `END;`,
          `$$;`,
        ].join("\n");
      }
      return [
        `CREATE OR REPLACE FUNCTION ${qName}(${routineParams.trim()})`,
        `RETURNS ${routineReturnType.trim() || "VOID"}`,
        `LANGUAGE sql AS $$`,
        `  ${routineBody.trim()}`,
        `$$;`,
      ].join("\n");
    }
    if (engine === "mssql") {
      return [
        `CREATE OR ALTER ${routineKind} ${qName} (${routineParams.trim()})`,
        routineKind === "FUNCTION" ? `RETURNS ${routineReturnType.trim() || "INT"}` : "",
        `AS`,
        `BEGIN`,
        `  ${routineBody.trim()}`,
        `END;`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      `CREATE ${routineKind} ${qName}(${routineParams.trim()})`,
      routineKind === "FUNCTION" ? `RETURNS ${routineReturnType.trim() || "INT"}` : "",
      `BEGIN`,
      `  ${routineBody.trim()}`,
      `END;`,
    ]
      .filter(Boolean)
      .join("\n");
  }, [
    schema,
    name,
    engine,
    kind,
    orReplace,
    viewSelectSql,
    seqStart,
    seqIncrement,
    seqCycle,
    enumValues,
    triggerTable,
    triggerTiming,
    triggerEvent,
    triggerBody,
    routineKind,
    routineParams,
    routineReturnType,
    routineBody,
  ]);

  const handleApply = async (confirmedProd = false) => {
    if (!target || readOnly) return;
    if (environment === "prod" && !confirmedProd) {
      useUiStore.getState().requestDangerConfirm({
        title: `Create ${kind} "${name}" on Production?`,
        environment,
        requireTypeObject: name,
        warnings: [
          {
            kind: "CREATE",
            line: 1,
            reason: `This executes DDL to create ${kind} "${name}" on Production.`,
            statementPreview: generatedSql.slice(0, 200),
            targetObject: name,
          },
        ],
        onConfirm: () => {
          void handleApply(true);
        },
      });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // For Postgres trigger we emit 2 statements (function + trigger)
      const statements =
        kind === "trigger" && engine === "postgres"
          ? generatedSql.split(/\n\n(?=CREATE TRIGGER)/i).map((s) => s.trim()).filter(Boolean)
          : [generatedSql];
      await api.applyDdlStatements(target.sessionId, statements, confirmedProd);
      useAuditStore.getState().record({
        connectionName: connName,
        environment,
        action: "DDL",
        summary: `Created ${kind} ${schema ? `${schema}.` : ""}${name}`,
        sqlPreview: generatedSql,
        status: "success",
      });
      await loadSessionMetadata(target.sessionId, true);
      pushToast({
        kind: "success",
        title: `Created ${kind} "${name}"`,
      });
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!target) return null;

  return (
    <ModalDialog
      open={true}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title="Visual Object Designer"
      description="Create Views, Materialized Views, Triggers, Functions/Procedures, Sequences, and Enum Types with live dialect-aware DDL."
      className="max-w-3xl"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "view", label: "View", supported: true },
              {
                id: "materializedView",
                label: "Materialized View",
                supported: engine === "postgres" || engine === "oracle",
              },
              { id: "trigger", label: "Trigger", supported: true },
              {
                id: "function",
                label: "Function / Proc",
                supported: engine !== "sqlite",
              },
              {
                id: "sequence",
                label: "Sequence",
                supported: engine === "postgres" || engine === "oracle" || engine === "mssql",
              },
              {
                id: "enum",
                label: "Enum Type (PG)",
                supported: engine === "postgres",
              },
            ] as const
          )
            .filter((item) => item.supported || item.id === kind)
            .map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setKind(item.id);
                setError(null);
              }}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                kind === item.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-muted hover:text-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
          <Badge variant="default" className="ml-auto">
            {engine}
          </Badge>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">Schema (optional)</label>
            <Input
              value={schema}
              onChange={(e) => setSchema(e.target.value)}
              placeholder="public / dbo"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">Object Name</label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        </div>

        {(kind === "view" || kind === "materializedView") && (
          <div className="space-y-2">
            {kind === "view" && engine !== "sqlite" && (
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={orReplace}
                  onChange={(e) => setOrReplace(e.target.checked)}
                />
                <span>Use OR REPLACE / OR ALTER</span>
              </label>
            )}
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">SELECT Query</label>
              <Textarea
                rows={4}
                value={viewSelectSql}
                onChange={(e) => setViewSelectSql(e.target.value)}
                className="text-xs"
              />
            </div>
          </div>
        )}

        {kind === "trigger" && (
          <div className="space-y-2">
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Target Table</label>
                {tablesInSchema.length > 0 ? (
                  <Select
                    value={triggerTable}
                    onValueChange={setTriggerTable}
                    options={tablesInSchema.map((t) => ({ value: t, label: t }))}
                  />
                ) : (
                  <Input
                    value={triggerTable}
                    onChange={(e) => setTriggerTable(e.target.value)}
                    placeholder="table_name"
                  />
                )}
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Timing</label>
                <Select
                  value={triggerTiming}
                  onValueChange={(v) => setTriggerTiming(v as "BEFORE" | "AFTER")}
                  options={[
                    { value: "BEFORE", label: "BEFORE" },
                    { value: "AFTER", label: "AFTER" },
                  ]}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Event</label>
                <Select
                  value={triggerEvent}
                  onValueChange={(v) => setTriggerEvent(v as "INSERT" | "UPDATE" | "DELETE")}
                  options={[
                    { value: "INSERT", label: "INSERT" },
                    { value: "UPDATE", label: "UPDATE" },
                    { value: "DELETE", label: "DELETE" },
                  ]}
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Trigger Body</label>
              <Textarea
                rows={4}
                value={triggerBody}
                onChange={(e) => setTriggerBody(e.target.value)}
                className="text-xs"
              />
            </div>
          </div>
        )}

        {kind === "function" && (
          <div className="space-y-2">
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Kind</label>
                <Select
                  value={routineKind}
                  onValueChange={(v) => setRoutineKind(v as "FUNCTION" | "PROCEDURE")}
                  options={[
                    { value: "FUNCTION", label: "FUNCTION" },
                    { value: "PROCEDURE", label: "PROCEDURE" },
                  ]}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Parameters</label>
                <Input
                  value={routineParams}
                  onChange={(e) => setRoutineParams(e.target.value)}
                  placeholder="p_id BIGINT"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-muted">Return Type</label>
                <Input
                  value={routineReturnType}
                  disabled={routineKind === "PROCEDURE"}
                  onChange={(e) => setRoutineReturnType(e.target.value)}
                  placeholder="INTEGER / TABLE(...)"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Routine Body</label>
              <Textarea
                rows={4}
                value={routineBody}
                onChange={(e) => setRoutineBody(e.target.value)}
                className="text-xs"
              />
            </div>
          </div>
        )}

        {kind === "sequence" && (
          <div className="grid grid-cols-3 gap-2 items-end">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Start With</label>
              <Input type="number" value={seqStart} onChange={(e) => setSeqStart(e.target.value)} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted">Increment By</label>
              <Input
                type="number"
                value={seqIncrement}
                onChange={(e) => setSeqIncrement(e.target.value)}
              />
            </div>
            <label className="flex h-8 items-center gap-2">
              <input
                type="checkbox"
                checked={seqCycle}
                onChange={(e) => setSeqCycle(e.target.checked)}
              />
              <span>CYCLE when max reached</span>
            </label>
          </div>
        )}

        {kind === "enum" && (
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted">
              Enum Values (comma-separated)
            </label>
            <Input
              value={enumValues}
              onChange={(e) => setEnumValues(e.target.value)}
              placeholder="pending, active, archived"
            />
          </div>
        )}

        {/* SQL Preview */}
        <div className="rounded-md border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-2.5 py-1">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
              <Code2 className="h-3.5 w-3.5" />
              Generated DDL Preview
            </span>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                void navigator.clipboard.writeText(generatedSql);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
              Copy
            </Button>
          </div>
          <pre className="max-h-44 overflow-auto p-2.5 text-[11px] text-foreground">
            {generatedSql}
          </pre>
        </div>

        {error && (
          <div className="rounded border border-danger/40 bg-danger/10 p-2 text-danger">
            {error}
          </div>
        )}

        <div className="flex items-center justify-between border-t border-border pt-2">
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              openQueryTab({
                sessionId: target.sessionId,
                connectionId,
                title: `Create ${name || kind}`,
                sql: generatedSql,
              });
              close();
            }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Open in SQL Editor
          </Button>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy || readOnly || !name.trim()}
              title={readOnly ? "Connection is read-only" : "Execute DDL statement"}
              onClick={() => void handleApply()}
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Create Object
            </Button>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
