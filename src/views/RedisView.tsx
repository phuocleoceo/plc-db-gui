import {
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  Key,
  Play,
  RefreshCw,
  Save,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { Badge, Button, Input, Textarea } from "../components/ui/primitives";
import {
  api,
  type RedisKeyDetail,
  type RedisKeyTreeNode,
  type RedisValuePayload,
} from "../lib/bindings";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

function KeyTreeItem({
  node,
  depth,
  selectedKey,
  onSelectKey,
}: {
  node: RedisKeyTreeNode;
  depth: number;
  selectedKey: string | null;
  onSelectKey: (key: string) => void;
}) {
  const [open, setOpen] = useState(depth < 1);

  if (node.isLeaf) {
    return (
      <div
        onClick={() => onSelectKey(node.fullPath)}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        className={`flex cursor-pointer items-center gap-1.5 rounded py-1 pr-2 text-xs ${
          selectedKey === node.fullPath
            ? "bg-primary/15 text-primary font-semibold"
            : "hover:bg-surface-muted text-foreground"
        }`}
      >
        <Key className="h-3 w-3 shrink-0 text-amber-500" />
        <span className="truncate">{node.segment}</span>
      </div>
    );
  }

  return (
    <div>
      <div
        onClick={() => setOpen((o) => !o)}
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
        className="flex cursor-pointer items-center justify-between gap-1 rounded py-1 pr-2 text-xs hover:bg-surface-muted"
      >
        <span className="flex items-center gap-1 truncate">
          {open ? <ChevronDown className="h-3 w-3 text-muted" /> : <ChevronRight className="h-3 w-3 text-muted" />}
          <Folder className="h-3 w-3 text-sky-500" />
          <span className="truncate font-medium">{node.segment}</span>
        </span>
        <span className="text-[10px] text-muted">{node.keyCount}</span>
      </div>
      {open &&
        node.children.map((child) => (
          <KeyTreeItem
            key={child.fullPath}
            node={child}
            depth={depth + 1}
            selectedKey={selectedKey}
            onSelectKey={onSelectKey}
          />
        ))}
    </div>
  );
}

export function RedisView({ tab }: { tab: WorkspaceTab }) {
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const [pattern, setPattern] = useState("*");
  const [tree, setTree] = useState<RedisKeyTreeNode[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [ttlDraft, setTtlDraft] = useState("-1");
  const [stringDraft, setStringDraft] = useState("");
  const [jsonDraft, setJsonDraft] = useState("");

  // Command Console
  const [cmdInput, setCmdInput] = useState("PING");
  const [consoleLog, setConsoleLog] = useState<string[]>([]);

  const [scanning, setScanning] = useState(false);
  // Read the pattern through a ref so typing in the box does not re-trigger a
  // full SCAN per keystroke; scans run on mount, Enter and the refresh button.
  const patternRef = useRef(pattern);
  patternRef.current = pattern;
  const scanSeq = useRef(0);

  const scanKeys = useCallback(async () => {
    const seq = ++scanSeq.current;
    setScanning(true);
    try {
      const nodes = await api.redisScanKeyTree(tab.sessionId, patternRef.current || "*", 500);
      if (seq === scanSeq.current) setTree(nodes);
    } catch (err) {
      if (seq === scanSeq.current) setStatusMessage(`Redis scan failed: ${String(err)}`);
    } finally {
      if (seq === scanSeq.current) setScanning(false);
    }
  }, [tab.sessionId, setStatusMessage]);

  useEffect(() => {
    void scanKeys();
  }, [scanKeys]);

  const loadKey = async (key: string) => {
    setSelectedKey(key);
    const res = await api.redisGetKey(tab.sessionId, key);
    setDetail(res);
    setTtlDraft(String(res.info.ttl));
    if (res.value.kind === "string") {
      setStringDraft(res.value.data);
    } else {
      setJsonDraft(JSON.stringify(res.value.data, null, 2));
    }
  };

  const handleSaveKey = async () => {
    if (!detail) return;
    let payload: RedisValuePayload;
    if (detail.value.kind === "string") {
      payload = { kind: "string", data: stringDraft };
    } else if (detail.value.kind === "hash") {
      payload = { kind: "hash", data: JSON.parse(jsonDraft) };
    } else if (detail.value.kind === "list") {
      payload = { kind: "list", data: JSON.parse(jsonDraft) };
    } else if (detail.value.kind === "set") {
      payload = { kind: "set", data: JSON.parse(jsonDraft) };
    } else {
      payload = { kind: "zSet", data: JSON.parse(jsonDraft) };
    }
    const ttl = Number(ttlDraft);
    await api.redisSetKey(tab.sessionId, detail.info.key, payload, Number.isNaN(ttl) ? null : ttl);
    setStatusMessage(`Saved Redis key "${detail.info.key}"`);
    await loadKey(detail.info.key);
  };

  const handleDeleteKey = async () => {
    if (!detail) return;
    await api.redisDeleteKey(tab.sessionId, detail.info.key);
    setDetail(null);
    setSelectedKey(null);
    await scanKeys();
  };

  const handleRunCommand = async () => {
    if (!cmdInput.trim()) return;
    const execId = `redis-${Date.now()}`;
    let reply = "";
    await api.executeScript(
      {
        sessionId: tab.sessionId,
        executionId: execId,
        sql: cmdInput,
        mode: "all",
        confirmDangerous: true,
      },
      (evt) => {
        if (evt.event === "resultSetReady") {
          const val = evt.data.result.rows[0]?.[0];
          if (val && "value" in val) reply = String(val.value);
        } else if (evt.event === "statementError") {
          reply = `ERR: ${evt.data.message}`;
        }
      },
    );
    setConsoleLog((prev) => [`> ${cmdInput}\n${reply}`, ...prev]);
    setCmdInput("");
  };

  return (
    <div className="h-full bg-background">
      <PanelGroup direction="horizontal">
        {/* Left: Key Namespace Tree */}
        <Panel defaultSize={30} minSize={20}>
          <div className="flex h-full flex-col border-r border-border bg-surface">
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
            <div className="flex-1 overflow-y-auto p-1">
              {tree.map((node) => (
                <KeyTreeItem
                  key={node.fullPath}
                  node={node}
                  depth={0}
                  selectedKey={selectedKey}
                  onSelectKey={(k) => void loadKey(k)}
                />
              ))}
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
                      <span className="font-semibold text-foreground">
                        {detail.info.key}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1 text-muted">
                        <Clock className="h-3.5 w-3.5" />
                        <span>TTL (s):</span>
                        <Input
                          value={ttlDraft}
                          onChange={(e) => setTtlDraft(e.target.value)}
                          className="h-6 w-20 tabular-nums"
                        />
                      </div>
                      <Button variant="primary" size="xs" onClick={handleSaveKey}>
                        <Save className="h-3.5 w-3.5" /> Save
                      </Button>
                      <Button variant="danger" size="xs" onClick={handleDeleteKey}>
                        <Trash2 className="h-3.5 w-3.5" /> Delete
                      </Button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex-1">
                    {detail.value.kind === "string" ? (
                      <Textarea
                        value={stringDraft}
                        onChange={(e) => setStringDraft(e.target.value)}
                        className="h-full resize-none p-2.5 font-mono"
                      />
                    ) : (
                      <Textarea
                        value={jsonDraft}
                        onChange={(e) => setJsonDraft(e.target.value)}
                        className="h-full resize-none p-2.5 font-mono"
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-muted">
                  Select a Redis key from the namespace tree to inspect or edit.
                </div>
              )}
            </Panel>

            <PanelResizeHandle className="h-1 bg-border hover:bg-primary/60" />

            {/* Interactive Redis CLI Console */}
            <Panel defaultSize={35} minSize={20}>
              <div className="flex h-full flex-col bg-surface text-xs">
                <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5">
                  <Terminal className="h-3.5 w-3.5 text-primary" />
                  <span className="font-semibold">Redis Command Console</span>
                  <Input
                    value={cmdInput}
                    onChange={(e) => setCmdInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleRunCommand();
                    }}
                    placeholder="GET my:key | HGETALL user:1 | INFO memory"
                    className="ml-2 flex-1 font-mono"
                  />
                  <Button variant="primary" size="xs" onClick={handleRunCommand}>
                    <Play className="h-3 w-3" /> Run
                  </Button>
                </div>
                <div className="flex-1 overflow-auto p-2.5 font-mono text-[11px] space-y-2">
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
    </div>
  );
}
