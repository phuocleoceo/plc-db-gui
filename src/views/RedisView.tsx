import {
  Activity,
  Braces,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock,
  Folder,
  Key,
  Play,
  Plus,
  RefreshCw,
  Save,
  Table2,
  Terminal,
  Trash2,
} from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { JsonCodeEditor } from "../components/Json/JsonCodeEditor";
import { Badge, Button, Input, ModalDialog, Select, Textarea } from "../components/ui/primitives";
import {
  api,
  type RedisKeyDetail,
  type RedisKeyTreeNode,
  type RedisValuePayload,
} from "../lib/bindings";
import { errorText, formatBytes } from "../lib/format";
import { isJsonContainerText, parseJson, tryCompactJson, tryFormatJson } from "../lib/json";
import { useConnectionStore } from "../stores/useConnectionStore";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

interface FlatRedisTreeRow {
  node: RedisKeyTreeNode;
  depth: number;
  expanded: boolean;
}

function flattenRedisTree(
  nodes: RedisKeyTreeNode[],
  expandedFolders: Record<string, boolean>,
  depth = 0,
  out: FlatRedisTreeRow[] = [],
): FlatRedisTreeRow[] {
  for (const node of nodes) {
    const expanded = node.isLeaf ? false : (expandedFolders[node.fullPath] ?? depth < 1);
    out.push({ node, depth, expanded });
    if (!node.isLeaf && expanded && node.children.length > 0) {
      flattenRedisTree(node.children, expandedFolders, depth + 1, out);
    }
  }
  return out;
}

function collectLeafKeys(nodes: RedisKeyTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.isLeaf) out.push(n.fullPath);
    else collectLeafKeys(n.children, out);
  }
  return out;
}

type ValueFormat = "table" | "raw" | "json";
type NewKeyKind = "string" | "hash" | "list" | "set" | "zSet";

export function RedisView({ tab, isDark }: { tab: WorkspaceTab; isDark: boolean }) {
  const session = useConnectionStore((s) => s.activeSessions[tab.sessionId]);
  const conn = useConnectionStore((s) => s.connections.find((c) => c.id === tab.connectionId));
  const readOnly = session?.readOnly ?? conn?.readOnly ?? false;

  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestDangerConfirm = useUiStore((s) => s.requestDangerConfirm);

  const [dbIndex, setDbIndex] = useState<number>(conn?.redisDb ?? 0);
  const [dbCount, setDbCount] = useState<number>(16);
  const [keyMemBytes, setKeyMemBytes] = useState<number | null>(null);
  const [pattern, setPattern] = useState("*");
  const [scanLimit, setScanLimit] = useState(500);
  const [tree, setTree] = useState<RedisKeyTreeNode[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [ttlDraft, setTtlDraft] = useState("-1");
  const [stringDraft, setStringDraft] = useState("");
  const [jsonDraft, setJsonDraft] = useState("");
  const [valueFormat, setValueFormat] = useState<ValueFormat>("raw");
  const [stringJsonDraft, setStringJsonDraft] = useState("");
  const stringWasPrettyRef = useRef(false);

  // Structured collection drafts
  const [hashRows, setHashRows] = useState<[string, string][]>([]);
  const [listItems, setListItems] = useState<string[]>([]);
  const [zsetRows, setZsetRows] = useState<[string, number][]>([]);

  // New Key modal
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyKind, setNewKeyKind] = useState<NewKeyKind>("string");
  const [newKeyTtl, setNewKeyTtl] = useState("-1");
  const [newKeyVal, setNewKeyVal] = useState("");

  // Server INFO modal
  const [infoOpen, setInfoOpen] = useState(false);
  const [infoText, setInfoText] = useState("");

  // Command Console
  const [cmdInput, setCmdInput] = useState("PING");
  const [consoleLog, setConsoleLog] = useState<string[]>([]);
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [cmdHistIdx, setCmdHistIdx] = useState(-1);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const treeScrollRef = useRef<HTMLDivElement>(null);

  const [scanning, setScanning] = useState(false);
  const patternRef = useRef(pattern);
  patternRef.current = pattern;
  const scanLimitRef = useRef(scanLimit);
  scanLimitRef.current = scanLimit;
  const scanSeq = useRef(0);

  const runRawRedis = useCallback(
    async (command: string): Promise<string> => {
      const execId = `redis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let reply = "";
      let errMsg: string | null = null;
      await api.executeScript(
        {
          sessionId: tab.sessionId,
          executionId: execId,
          sql: command,
          mode: "all",
          confirmDangerous: true,
        },
        (evt) => {
          if (evt.event === "resultSetReady") {
            const res = evt.data.result;
            // P3-09: Render all rows/columns returned by multi-row commands (KEYS, HGETALL, LRANGE, INFO)
            reply = res.rows
              .map((row) =>
                row
                  .map((cell) => {
                    if (!cell || cell.type === "null") return "(nil)";
                    return "value" in cell ? String(cell.value) : "";
                  })
                  .join("\t"),
              )
              .join("\n");
            // P1-05: Always release ResultStore buffer immediately
            if (res.resultId) {
              void api.releaseResult(res.resultId).catch(() => undefined);
            }
          } else if (evt.event === "statementError") {
            errMsg = evt.data.message;
          }
        },
      );
      if (errMsg) throw new Error(errMsg);
      return reply;
    },
    [tab.sessionId],
  );

  const scanKeys = useCallback(async () => {
    const seq = ++scanSeq.current;
    setScanning(true);
    try {
      const nodes = await api.redisScanKeyTree(
        tab.sessionId,
        patternRef.current || "*",
        scanLimitRef.current,
      );
      if (seq === scanSeq.current) setTree(nodes);
    } catch (err) {
      if (seq === scanSeq.current) setStatusMessage(`Redis scan failed: ${errorText(err)}`);
    } finally {
      if (seq === scanSeq.current) setScanning(false);
    }
  }, [tab.sessionId, setStatusMessage]);

  useEffect(() => {
    void scanKeys();
  }, [scanKeys]);

  // P3-09: Load dynamic Redis database count (CONFIG GET databases)
  useEffect(() => {
    void api
      .listDatabases(tab.sessionId)
      .then((dbs) => {
        if (dbs.length > 0) setDbCount(dbs.length);
      })
      .catch(() => undefined);
  }, [tab.sessionId]);

  const handleSwitchDb = async (nextDb: number) => {
    try {
      await api.redisSelectDb(tab.sessionId, nextDb);
      setDbIndex(nextDb);
      setDetail(null);
      setSelectedKey(null);
      await scanKeys();
      setStatusMessage(`Switched Redis to DB ${nextDb}`);
    } catch (err) {
      pushToast({ kind: "error", title: `Failed to switch to DB ${nextDb}`, detail: errorText(err) });
    }
  };

  const handleOpenServerInfo = async () => {
    setInfoOpen(true);
    setInfoText("Loading Redis INFO...");
    try {
      const [serverInfo, memInfo, keyspace] = await Promise.all([
        runRawRedis("INFO server"),
        runRawRedis("INFO memory"),
        runRawRedis("INFO keyspace"),
      ]);
      setInfoText([serverInfo, memInfo, keyspace].join("\n\n"));
    } catch (err) {
      setInfoText(`Error loading INFO: ${errorText(err)}`);
    }
  };

  const loadKey = async (key: string) => {
    setSelectedKey(key);
    setKeyMemBytes(null);
    let res: RedisKeyDetail;
    try {
      res = await api.redisGetKey(tab.sessionId, key);
    } catch (err) {
      pushToast({ kind: "error", title: `Failed to load key "${key}"`, detail: errorText(err) });
      return;
    }
    setDetail(res);
    // P3-09: Best-effort MEMORY USAGE lookup for the selected key
    void runRawRedis(`MEMORY USAGE "${key.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`)
      .then((raw) => {
        const bytes = Number(raw.trim());
        if (Number.isFinite(bytes) && bytes >= 0) setKeyMemBytes(bytes);
      })
      .catch(() => undefined);
    setTtlDraft(String(res.info.ttl));
    if (res.value.kind === "string") {
      const raw = res.value.data;
      setStringDraft(raw);
      stringWasPrettyRef.current = raw.includes("\n");
      const looksJson = isJsonContainerText(raw);
      setStringJsonDraft(looksJson ? tryFormatJson(raw) : raw);
      setValueFormat(looksJson ? "json" : "raw");
    } else {
      setJsonDraft(JSON.stringify(res.value.data, null, 2));
      if (res.value.kind === "hash") setHashRows(res.value.data);
      else if (res.value.kind === "list" || res.value.kind === "set") setListItems(res.value.data);
      else if (res.value.kind === "zSet") setZsetRows(res.value.data);
      setValueFormat("table");
    }
  };

  const stringValueFromJsonDraft = (): string | null => {
    if (!parseJson(stringJsonDraft).ok) return null;
    return stringWasPrettyRef.current
      ? tryFormatJson(stringJsonDraft)
      : tryCompactJson(stringJsonDraft);
  };

  const changeValueFormat = (next: ValueFormat) => {
    if (next === valueFormat || !detail) return;
    if (detail.value.kind === "string") {
      if (next === "json") {
        setStringJsonDraft(tryFormatJson(stringDraft));
      } else {
        setStringDraft(stringValueFromJsonDraft() ?? stringJsonDraft);
      }
    } else {
      if (valueFormat === "table") {
        const data =
          detail.value.kind === "hash"
            ? hashRows
            : detail.value.kind === "zSet"
              ? zsetRows
              : listItems;
        setJsonDraft(JSON.stringify(data, null, 2));
      } else if (next === "table") {
        const parsed = parseJson(jsonDraft);
        if (parsed.ok && Array.isArray(parsed.value)) {
          if (detail.value.kind === "hash") setHashRows(parsed.value as [string, string][]);
          else if (detail.value.kind === "zSet") setZsetRows(parsed.value as [string, number][]);
          else setListItems(parsed.value as string[]);
        }
      }
    }
    setValueFormat(next);
  };

  const handleSaveKey = async () => {
    if (!detail || detail.readOnlyReason || readOnly) return;
    let payload: RedisValuePayload;
    try {
      if (detail.value.kind === "string") {
        let data = stringDraft;
        if (valueFormat === "json") {
          const fromJson = stringValueFromJsonDraft();
          if (fromJson === null) {
            throw new Error(
              "The value is not valid JSON. Fix it, or switch to RAW to save it as plain text.",
            );
          }
          data = fromJson;
        }
        payload = { kind: "string", data };
      } else if (valueFormat === "table") {
        payload =
          detail.value.kind === "hash"
            ? { kind: "hash", data: hashRows.filter(([k]) => k.length > 0) }
            : detail.value.kind === "list"
              ? { kind: "list", data: listItems }
              : detail.value.kind === "set"
                ? { kind: "set", data: listItems }
                : { kind: "zSet", data: zsetRows };
      } else {
        const parsed = parseJson(jsonDraft);
        if (!parsed.ok) throw new Error(`Invalid JSON: ${parsed.error}`);
        const data = parsed.value as never;
        payload =
          detail.value.kind === "hash"
            ? { kind: "hash", data }
            : detail.value.kind === "list"
              ? { kind: "list", data }
              : detail.value.kind === "set"
                ? { kind: "set", data }
                : { kind: "zSet", data };
      }
      const ttl = Number(ttlDraft);
      await api.redisSetKey(tab.sessionId, detail.info.key, payload, Number.isNaN(ttl) ? null : ttl);
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Failed to save "${detail.info.key}"`,
        detail: errorText(err),
      });
      return;
    }
    setStatusMessage(`Saved Redis key "${detail.info.key}"`);
    pushToast({ kind: "success", title: `Saved key "${detail.info.key}"` });
    const keepFormat = valueFormat;
    await loadKey(detail.info.key);
    setValueFormat(keepFormat);
  };

  const handleCreateNewKey = async () => {
    const key = newKeyName.trim();
    if (!key) return;
    try {
      let payload: RedisValuePayload;
      if (newKeyKind === "string") {
        payload = { kind: "string", data: newKeyVal };
      } else if (newKeyKind === "hash") {
        const parsed = newKeyVal.trim() ? JSON.parse(newKeyVal) : [["field1", "value1"]];
        payload = { kind: "hash", data: parsed };
      } else if (newKeyKind === "list") {
        const parsed = newKeyVal.trim() ? JSON.parse(newKeyVal) : ["item1"];
        payload = { kind: "list", data: parsed };
      } else if (newKeyKind === "set") {
        const parsed = newKeyVal.trim() ? JSON.parse(newKeyVal) : ["member1"];
        payload = { kind: "set", data: parsed };
      } else {
        const parsed = newKeyVal.trim() ? JSON.parse(newKeyVal) : [["member1", 1]];
        payload = { kind: "zSet", data: parsed };
      }
      const ttl = Number(newKeyTtl);
      await api.redisSetKey(tab.sessionId, key, payload, Number.isNaN(ttl) ? null : ttl);
      setNewKeyOpen(false);
      setNewKeyName("");
      setNewKeyVal("");
      await scanKeys();
      await loadKey(key);
      pushToast({ kind: "success", title: `Created Redis key "${key}"` });
    } catch (err) {
      pushToast({ kind: "error", title: "Failed to create key", detail: errorText(err) });
    }
  };

  const handleDeleteKey = async (confirmedProd = false) => {
    if (!detail || readOnly) return;
    if (session?.environment === "prod" && !confirmedProd) {
      requestDangerConfirm({
        title: `Delete Redis key "${detail.info.key}" on Production?`,
        description: `This permanently deletes key "${detail.info.key}" from Redis DB ${dbIndex}.`,
        connectionId: tab.connectionId,
        connectionName: session?.connectionName,
        connectionColor: session?.color,
        environment: session?.environment,
        readOnly,
        confirmLabel: "Delete Key",
        warnings: [
          {
            kind: "DELETE",
            line: 0,
            reason: `DEL ${detail.info.key} cannot be undone.`,
            statementPreview: `DEL ${detail.info.key}`,
            targetObject: detail.info.key,
          },
        ],
        onConfirm: () => {
          void handleDeleteKey(true);
        },
      });
      return;
    }
    try {
      await api.redisDeleteKey(tab.sessionId, detail.info.key, confirmedProd);
    } catch (err) {
      pushToast({
        kind: "error",
        title: `Failed to delete "${detail.info.key}"`,
        detail: errorText(err),
      });
      return;
    }
    setDetail(null);
    setSelectedKey(null);
    await scanKeys();
  };

  const handleBulkDeleteFiltered = () => {
    const keys = collectLeafKeys(tree);
    if (keys.length === 0 || readOnly) return;
    requestDangerConfirm({
      title: `Delete ${keys.length} scanned Redis key(s)?`,
      description: `This permanently deletes all ${keys.length} currently loaded keys matching "${pattern}".`,
      connectionId: tab.connectionId,
      connectionName: session?.connectionName,
      connectionColor: session?.color,
      environment: session?.environment,
      readOnly,
      requireTypeObject: keys.length > 5 ? pattern : null,
      confirmLabel: `Delete ${keys.length} Key(s)`,
      warnings: [
        {
          kind: "DELETE",
          line: 0,
          reason: `Will delete ${keys.length} keys in Redis DB ${dbIndex}.`,
          statementPreview: keys.slice(0, 5).join(", "),
        },
      ],
      onConfirm: () => {
        void (async () => {
          for (const k of keys) {
            await api.redisDeleteKey(tab.sessionId, k, true);
          }
          setDetail(null);
          setSelectedKey(null);
          await scanKeys();
          pushToast({ kind: "success", title: `Deleted ${keys.length} Redis key(s)` });
        })();
      },
    });
  };

  const isStringKey = detail?.value.kind === "string";
  const valueLocked = Boolean(detail?.readOnlyReason) || readOnly;
  const activeJsonText = isStringKey ? stringJsonDraft : jsonDraft;
  const jsonInvalid = valueFormat === "json" && !!detail && !parseJson(activeJsonText).ok;

  const handleRunCommand = async () => {
    const cmd = cmdInput.trim();
    if (!cmd) return;
    setCmdInput("");
    setCmdHistory((prev) => [cmd, ...prev.filter((c) => c !== cmd)].slice(0, 100));
    setCmdHistIdx(-1);
    try {
      const reply = await runRawRedis(cmd);
      setConsoleLog((prev) => [`> ${cmd}\n${reply}`, ...prev].slice(0, 500));
    } catch (err) {
      setConsoleLog((prev) => [`> ${cmd}\nERR: ${errorText(err)}`, ...prev].slice(0, 500));
    }
  };

  const leafKeys = useMemo(() => collectLeafKeys(tree), [tree]);
  const totalKeysLoaded = leafKeys.length;
  const flatTreeRows = useMemo(
    () => flattenRedisTree(tree, expandedFolders),
    [tree, expandedFolders],
  );
  const treeVirtualizer = useVirtualizer({
    count: flatTreeRows.length,
    getScrollElement: () => treeScrollRef.current,
    estimateSize: () => 26,
    overscan: 16,
  });

  return (
    <div className="h-full bg-background">
      <PanelGroup direction="horizontal">
        {/* Left: Key Namespace Tree */}
        <Panel defaultSize={30} minSize={20}>
          <div className="flex h-full flex-col border-r border-border bg-surface">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border p-2">
              <Select
                size="xs"
                aria-label="Redis database index"
                className="w-20"
                value={String(dbIndex)}
                onValueChange={(v) => void handleSwitchDb(Number(v))}
                options={Array.from({ length: Math.max(1, dbCount) }, (_, i) => ({
                  value: String(i),
                  label: `DB ${i}`,
                }))}
              />
              {!readOnly && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    setNewKeyKind("string");
                    setNewKeyVal("");
                    setNewKeyOpen(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" /> Key
                </Button>
              )}
              <Button
                variant="outline"
                size="xs"
                onClick={() => void handleOpenServerInfo()}
                title="Redis Server INFO & Memory"
              >
                <Activity className="h-3.5 w-3.5" /> Info
              </Button>
              {!readOnly && pattern.trim() !== "*" && totalKeysLoaded > 0 && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={handleBulkDeleteFiltered}
                  title={`Delete all ${totalKeysLoaded} keys matching "${pattern}"`}
                >
                  <Trash2 className="h-3.5 w-3.5 text-danger" />
                </Button>
              )}
            </div>

            <div className="flex items-center gap-1.5 border-b border-border p-2">
              <Input
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void scanKeys();
                }}
                placeholder="Pattern (e.g. user:*)"
              />
              <Button variant="outline" size="xs" onClick={() => void scanKeys()} disabled={scanning}>
                <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
              </Button>
            </div>

            <div ref={treeScrollRef} className="flex-1 overflow-y-auto p-1">
              <div
                style={{
                  height: treeVirtualizer.getTotalSize(),
                  width: "100%",
                  position: "relative",
                }}
              >
                {treeVirtualizer.getVirtualItems().map((vItem) => {
                  const row = flatTreeRows[vItem.index];
                  if (!row) return null;
                  const { node, depth, expanded } = row;
                  return (
                    <div
                      key={node.fullPath}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: vItem.size,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      {node.isLeaf ? (
                        <div
                          onClick={() => void loadKey(node.fullPath)}
                          style={{ paddingLeft: `${depth * 14 + 8}px` }}
                          className={`flex h-full cursor-pointer items-center gap-1.5 rounded pr-2 text-xs ${
                            selectedKey === node.fullPath
                              ? "bg-primary/15 text-primary font-semibold"
                              : "hover:bg-surface-muted text-foreground"
                          }`}
                        >
                          <Key className="h-3 w-3 shrink-0 text-amber-500" />
                          <span className="truncate">{node.segment}</span>
                        </div>
                      ) : (
                        <div
                          onClick={() =>
                            setExpandedFolders((prev) => ({
                              ...prev,
                              [node.fullPath]: !expanded,
                            }))
                          }
                          style={{ paddingLeft: `${depth * 14 + 4}px` }}
                          className="flex h-full cursor-pointer items-center justify-between gap-1 rounded pr-2 text-xs hover:bg-surface-muted"
                        >
                          <span className="flex items-center gap-1 truncate">
                            {expanded ? (
                              <ChevronDown className="h-3 w-3 text-muted" />
                            ) : (
                              <ChevronRight className="h-3 w-3 text-muted" />
                            )}
                            <Folder className="h-3 w-3 text-sky-500" />
                            <span className="truncate font-medium">{node.segment}</span>
                          </span>
                          <span className="text-[10px] text-muted">{node.keyCount}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {totalKeysLoaded >= scanLimit && scanLimit < 10000 && (
                <div className="p-2 text-center">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      const next = Math.min(10000, scanLimit * 2);
                      setScanLimit(next);
                      scanLimitRef.current = next;
                      void scanKeys();
                    }}
                  >
                    Load more keys (currently {scanLimit})
                  </Button>
                </div>
              )}
            </div>
          </div>
        </Panel>

        <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />

        {/* Right: Key Editor + Command Console */}
        <Panel minSize={40}>
          <PanelGroup direction="vertical">
            <Panel defaultSize={65} minSize={30}>
              {detail ? (
                <div className="flex h-full flex-col p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                    <div className="flex items-center gap-2">
                      <Badge variant="dev">{detail.info.keyType}</Badge>
                      <span className="font-semibold text-foreground">{detail.info.key}</span>
                      {keyMemBytes !== null && (
                        <span title="Redis MEMORY USAGE">
                          <Badge variant="default">{formatBytes(keyMemBytes)}</Badge>
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1 text-muted">
                        <Clock className="h-3.5 w-3.5" />
                        <span>TTL (s):</span>
                        <Input
                          value={ttlDraft}
                          disabled={valueLocked}
                          onChange={(e) => setTtlDraft(e.target.value)}
                          className="h-6 w-20 tabular-nums"
                        />
                      </div>
                      {!readOnly && (
                        <>
                          <Button
                            variant="primary"
                            size="xs"
                            onClick={handleSaveKey}
                            disabled={valueLocked}
                            title={detail.readOnlyReason ?? undefined}
                          >
                            <Save className="h-3.5 w-3.5" /> Save
                          </Button>
                          <Button variant="danger" size="xs" onClick={() => void handleDeleteKey()}>
                            <Trash2 className="h-3.5 w-3.5" /> Delete
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {detail.readOnlyReason && (
                    <div className="mt-2 flex items-start gap-1.5 rounded border border-warning/40 bg-warning/10 px-2 py-1.5 text-warning">
                      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{detail.readOnlyReason}</span>
                    </div>
                  )}

                  <div className="mt-2 flex items-center gap-2">
                    <span className="font-medium text-muted">View as</span>
                    <Select
                      size="xs"
                      value={valueFormat}
                      onValueChange={(v) => changeValueFormat(v as ValueFormat)}
                      options={
                        isStringKey
                          ? [
                              { value: "raw", label: "RAW" },
                              { value: "json", label: "JSON" },
                            ]
                          : [
                              { value: "table", label: "Table" },
                              { value: "json", label: "JSON" },
                              { value: "raw", label: "RAW" },
                            ]
                      }
                      className="w-24"
                      aria-label="Value format"
                    />
                    {detail.info.size != null && (
                      <span className="text-muted">
                        {isStringKey
                          ? `${detail.info.size.toLocaleString()} bytes`
                          : `${detail.info.size.toLocaleString()} items`}
                      </span>
                    )}
                    {jsonInvalid && (
                      <span className="flex items-center gap-1 text-warning">
                        <CircleAlert className="h-3.5 w-3.5" />
                        Not valid JSON
                      </span>
                    )}
                    <div className="flex-1" />
                    {valueFormat === "json" && !valueLocked && (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={jsonInvalid}
                        title="Pretty-print JSON"
                        onClick={() =>
                          isStringKey
                            ? setStringJsonDraft(tryFormatJson(stringJsonDraft))
                            : setJsonDraft(tryFormatJson(jsonDraft))
                        }
                      >
                        <Braces className="h-3.5 w-3.5" /> Format
                      </Button>
                    )}
                  </div>

                  <div className="mt-1.5 min-h-0 flex-1 overflow-auto rounded border border-border">
                    {!isStringKey && valueFormat === "table" ? (
                      <div className="p-2 space-y-2">
                        {detail.value.kind === "hash" && (
                          <>
                            <table className="w-full border-collapse text-left text-[11px]">
                              <thead className="bg-surface text-muted">
                                <tr>
                                  <th className="border-b border-border px-2 py-1">Field</th>
                                  <th className="border-b border-border px-2 py-1">Value</th>
                                  {!valueLocked && <th className="border-b border-border px-2 py-1 w-10" />}
                                </tr>
                              </thead>
                              <tbody>
                                {hashRows.map(([k, v], i) => (
                                  <tr key={i} className="border-b border-border/50">
                                    <td className="px-1.5 py-1">
                                      <Input
                                        value={k}
                                        disabled={valueLocked}
                                        onChange={(e) =>
                                          setHashRows((prev) =>
                                            prev.map((row, idx) =>
                                              idx === i ? [e.target.value, row[1]] : row,
                                            ),
                                          )
                                        }
                                        className="h-6 text-[11px]"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        value={v}
                                        disabled={valueLocked}
                                        onChange={(e) =>
                                          setHashRows((prev) =>
                                            prev.map((row, idx) =>
                                              idx === i ? [row[0], e.target.value] : row,
                                            ),
                                          )
                                        }
                                        className="h-6 text-[11px]"
                                      />
                                    </td>
                                    {!valueLocked && (
                                      <td className="px-1.5 py-1 text-right">
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          onClick={() =>
                                            setHashRows((prev) => prev.filter((_, idx) => idx !== i))
                                          }
                                        >
                                          <Trash2 className="h-3 w-3 text-danger" />
                                        </Button>
                                      </td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {!valueLocked && (
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => setHashRows((prev) => [...prev, ["", ""]])}
                              >
                                <Plus className="h-3 w-3" /> Add Field
                              </Button>
                            )}
                          </>
                        )}

                        {(detail.value.kind === "list" || detail.value.kind === "set") && (
                          <>
                            <table className="w-full border-collapse text-left text-[11px]">
                              <thead className="bg-surface text-muted">
                                <tr>
                                  <th className="border-b border-border px-2 py-1 w-12">#</th>
                                  <th className="border-b border-border px-2 py-1">
                                    {detail.value.kind === "list" ? "Element" : "Member"}
                                  </th>
                                  {!valueLocked && <th className="border-b border-border px-2 py-1 w-10" />}
                                </tr>
                              </thead>
                              <tbody>
                                {listItems.map((item, i) => (
                                  <tr key={i} className="border-b border-border/50">
                                    <td className="px-2 py-1 text-muted">{i}</td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        value={item}
                                        disabled={valueLocked}
                                        onChange={(e) =>
                                          setListItems((prev) =>
                                            prev.map((x, idx) => (idx === i ? e.target.value : x)),
                                          )
                                        }
                                        className="h-6 text-[11px]"
                                      />
                                    </td>
                                    {!valueLocked && (
                                      <td className="px-1.5 py-1 text-right">
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          onClick={() =>
                                            setListItems((prev) => prev.filter((_, idx) => idx !== i))
                                          }
                                        >
                                          <Trash2 className="h-3 w-3 text-danger" />
                                        </Button>
                                      </td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {!valueLocked && (
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => setListItems((prev) => [...prev, ""])}
                              >
                                <Plus className="h-3 w-3" /> Add Item
                              </Button>
                            )}
                          </>
                        )}

                        {detail.value.kind === "zSet" && (
                          <>
                            <table className="w-full border-collapse text-left text-[11px]">
                              <thead className="bg-surface text-muted">
                                <tr>
                                  <th className="border-b border-border px-2 py-1">Member</th>
                                  <th className="border-b border-border px-2 py-1 w-28">Score</th>
                                  {!valueLocked && <th className="border-b border-border px-2 py-1 w-10" />}
                                </tr>
                              </thead>
                              <tbody>
                                {zsetRows.map(([member, score], i) => (
                                  <tr key={i} className="border-b border-border/50">
                                    <td className="px-1.5 py-1">
                                      <Input
                                        value={member}
                                        disabled={valueLocked}
                                        onChange={(e) =>
                                          setZsetRows((prev) =>
                                            prev.map((row, idx) =>
                                              idx === i ? [e.target.value, row[1]] : row,
                                            ),
                                          )
                                        }
                                        className="h-6 text-[11px]"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        type="number"
                                        value={score}
                                        disabled={valueLocked}
                                        onChange={(e) =>
                                          setZsetRows((prev) =>
                                            prev.map((row, idx) =>
                                              idx === i ? [row[0], Number(e.target.value) || 0] : row,
                                            ),
                                          )
                                        }
                                        className="h-6 text-[11px]"
                                      />
                                    </td>
                                    {!valueLocked && (
                                      <td className="px-1.5 py-1 text-right">
                                        <Button
                                          variant="ghost"
                                          size="xs"
                                          onClick={() =>
                                            setZsetRows((prev) => prev.filter((_, idx) => idx !== i))
                                          }
                                        >
                                          <Trash2 className="h-3 w-3 text-danger" />
                                        </Button>
                                      </td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {!valueLocked && (
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => setZsetRows((prev) => [...prev, ["", 0]])}
                              >
                                <Plus className="h-3 w-3" /> Add Member
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    ) : valueFormat === "json" ? (
                      <JsonCodeEditor
                        key={detail.info.key}
                        value={activeJsonText}
                        onChange={isStringKey ? setStringJsonDraft : setJsonDraft}
                        isDark={isDark}
                        readOnly={valueLocked}
                        onSave={() => void handleSaveKey()}
                      />
                    ) : isStringKey ? (
                      <Textarea
                        value={stringDraft}
                        onChange={(e) => setStringDraft(e.target.value)}
                        readOnly={valueLocked}
                        className="h-full resize-none rounded-none border-0 p-2.5"
                        spellCheck={false}
                      />
                    ) : (
                      <Textarea
                        value={jsonDraft}
                        onChange={(e) => setJsonDraft(e.target.value)}
                        readOnly={valueLocked}
                        className="h-full resize-none rounded-none border-0 p-2.5"
                        spellCheck={false}
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted">
                  <Table2 className="h-6 w-6 opacity-40" />
                  <span>Select a Redis key from the namespace tree or create a new key.</span>
                </div>
              )}
            </Panel>

            <PanelResizeHandle className="h-1 bg-border hover:bg-primary/60" />

            {/* Interactive Redis CLI Console */}
            <Panel defaultSize={35} minSize={20}>
              <div className="flex h-full flex-col bg-surface text-xs">
                <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5">
                  <Terminal className="h-3.5 w-3.5 text-primary" />
                  <span className="font-semibold">Redis Command Console (DB {dbIndex})</span>
                  <Input
                    value={cmdInput}
                    onChange={(e) => {
                      setCmdInput(e.target.value);
                      setCmdHistIdx(-1);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void handleRunCommand();
                      } else if (e.key === "ArrowUp" && cmdHistory.length > 0) {
                        e.preventDefault();
                        const nextIdx = Math.min(cmdHistory.length - 1, cmdHistIdx + 1);
                        setCmdHistIdx(nextIdx);
                        setCmdInput(cmdHistory[nextIdx] ?? "");
                      } else if (e.key === "ArrowDown" && cmdHistIdx >= 0) {
                        e.preventDefault();
                        const nextIdx = cmdHistIdx - 1;
                        setCmdHistIdx(nextIdx);
                        setCmdInput(nextIdx < 0 ? "" : (cmdHistory[nextIdx] ?? ""));
                      }
                    }}
                    placeholder="GET my:key | HGETALL user:1 | XRANGE mystream - + COUNT 20"
                    className="ml-2 flex-1"
                  />
                  <Button variant="primary" size="xs" onClick={handleRunCommand}>
                    <Play className="h-3 w-3" /> Run
                  </Button>
                </div>
                <div className="flex-1 space-y-2 overflow-auto p-2.5 text-[11px]">
                  {consoleLog.map((entry, idx) => (
                    <pre key={idx} className="whitespace-pre-wrap text-foreground">
                      {entry}
                    </pre>
                  ))}
                </div>
              </div>
            </Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>

      {/* New Key Modal */}
      <ModalDialog
        open={newKeyOpen}
        onOpenChange={setNewKeyOpen}
        title={`Add New Redis Key (DB ${dbIndex})`}
        className="max-w-md"
      >
        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="font-medium text-muted">Key Name *</span>
            <Input
              autoFocus
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="session:user:42"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <span className="block font-medium text-muted">Type</span>
              <Select
                aria-label="Key type"
                value={newKeyKind}
                onValueChange={(v) => setNewKeyKind(v as NewKeyKind)}
                options={[
                  { value: "string", label: "String" },
                  { value: "hash", label: "Hash" },
                  { value: "list", label: "List" },
                  { value: "set", label: "Set" },
                  { value: "zSet", label: "Sorted Set (ZSet)" },
                ]}
              />
            </div>
            <label className="space-y-1">
              <span className="font-medium text-muted">TTL (seconds, -1 = none)</span>
              <Input value={newKeyTtl} onChange={(e) => setNewKeyTtl(e.target.value)} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="font-medium text-muted">
              Initial Value{" "}
              {newKeyKind === "hash"
                ? '(JSON pairs, e.g. [["field","val"]])'
                : newKeyKind === "zSet"
                  ? '(JSON pairs, e.g. [["member",1]])'
                  : newKeyKind !== "string"
                    ? '(JSON array, e.g. ["a","b"])'
                    : ""}
            </span>
            <Textarea
              value={newKeyVal}
              onChange={(e) => setNewKeyVal(e.target.value)}
              rows={4}
              placeholder={
                newKeyKind === "string"
                  ? "hello world"
                  : newKeyKind === "hash"
                    ? '[["field1", "value1"]]'
                    : newKeyKind === "zSet"
                      ? '[["member1", 1]]'
                      : '["item1", "item2"]'
              }
            />
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setNewKeyOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void handleCreateNewKey()}>
              Create Key
            </Button>
          </div>
        </div>
      </ModalDialog>

      {/* Server INFO Modal */}
      <ModalDialog
        open={infoOpen}
        onOpenChange={setInfoOpen}
        title="Redis Server INFO"
        className="max-w-2xl"
      >
        <pre className="max-h-96 overflow-auto rounded border border-border bg-background p-3 text-[11px] text-foreground">
          {infoText}
        </pre>
      </ModalDialog>
    </div>
  );
}
