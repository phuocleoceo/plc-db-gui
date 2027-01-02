import {
  Bot,
  Check,
  Copy,
  CornerDownLeft,
  Loader2,
  Replace,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { api, type DatabaseEngine, type SchemaCache } from "../../lib/bindings";
import { errorText } from "../../lib/format";
import { useUiStore } from "../../stores/useUiStore";
import { Badge, Button, Textarea } from "../ui/primitives";

interface AiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sqlBlock?: string | null;
}

interface AiAssistantDrawerProps {
  engine: DatabaseEngine;
  schemaCache: SchemaCache | null;
  currentSql?: string;
  getCurrentSql?: () => string;
  explainPlan?: string | null;
  lastError?: string | null;
  onInsertSql: (sql: string) => void;
  onReplaceSql: (sql: string) => void;
  onClose: () => void;
}

function buildCompactSchemaSummary(cache: SchemaCache | null): string {
  if (!cache || cache.tables.length === 0) return "(No schema metadata loaded)";
  return cache.tables
    .slice(0, 80)
    .map((t) => {
      const name = t.schema ? `${t.schema}.${t.name}` : t.name;
      const cols = t.columns
        .slice(0, 20)
        .map((c) => `${c.name}:${c.dataType}${c.isPrimaryKey ? "[PK]" : ""}`)
        .join(", ");
      return `- ${name} (${cols})`;
    })
    .join("\n");
}

function extractFirstSqlBlock(markdown: string): string | null {
  const match = /```(?:sql)?\s*\n([\s\S]*?)```/i.exec(markdown);
  if (match && match[1]?.trim()) return match[1].trim();
  const trimmed = markdown.trim();
  if (/^(SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|EXPLAIN)\b/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function AiAssistantDrawer({
  engine,
  schemaCache,
  currentSql,
  getCurrentSql,
  explainPlan,
  lastError,
  onInsertSql,
  onReplaceSql,
  onClose,
}: AiAssistantDrawerProps) {
  const aiConfig = useUiStore((s) => s.aiConfig);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);

  const [prompt, setPrompt] = useState("");
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const resolveCurrentSql = () => (getCurrentSql ? getCurrentSql() : (currentSql ?? ""));

  const sendPrompt = async (userText: string) => {
    const trimmed = userText.trim();
    if (!trimmed || !aiConfig.enabled || loading) return;
    const seq = ++requestSeqRef.current;

    const userMsg: AiMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: trimmed,
    };
    setMessages((prev) => [...prev, userMsg]);
    setPrompt("");
    setLoading(true);
    setError(null);

    const schemaContext = buildCompactSchemaSummary(schemaCache);
    const systemPrompt = [
      `You are an expert ${engine} SQL assistant embedded in a database GUI.`,
      "Respond concisely. When returning SQL, wrap it inside a single ```sql ... ``` fenced block.",
      "Never invent tables or columns outside the provided schema unless asked.",
      "Database schema (metadata only, no row data):",
      schemaContext,
    ].join("\n");

    try {
      const resp = await api.aiChatCompletion({
        provider: aiConfig.provider,
        endpoint: aiConfig.endpoint,
        model: aiConfig.model,
        messages: [
          { role: "system", content: systemPrompt },
          ...messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
          { role: "user", content: trimmed },
        ],
        apiKeyOverride: aiConfig.apiKey.trim() || null,
      });

      const assistantText = resp.content;
      if (requestSeqRef.current !== seq) return;
      if (!assistantText.trim()) {
        throw new Error("Empty response from AI provider.");
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: assistantText,
          sqlBlock: extractFirstSqlBlock(assistantText),
        },
      ]);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(errorText(err));
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  const handleCancelRequest = () => {
    requestSeqRef.current += 1;
    setLoading(false);
  };

  const handleClearChat = () => {
    requestSeqRef.current += 1;
    setLoading(false);
    setMessages([]);
    setError(null);
  };

  return (
    <div className="flex h-full flex-col border-l border-border bg-surface text-xs">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Bot className="h-3.5 w-3.5 text-primary" />
          <span>AI SQL Assistant</span>
          {aiConfig.enabled && <Badge variant="dev">{aiConfig.provider}</Badge>}
        </div>
        <div className="flex items-center gap-1">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={handleClearChat}
              title="Clear chat history"
              className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="Configure AI provider in Settings"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Close AI Assistant"
            className="rounded p-1 text-muted hover:bg-surface-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1.5 border-b border-border bg-primary/5 px-3 py-1 text-[10px] text-muted">
        <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-600" />
        <span>Schema-only context ({schemaCache?.tables.length ?? 0} tables). Row data is never sent.</span>
      </div>

      {!aiConfig.enabled ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-center">
          <Bot className="h-8 w-8 text-muted" />
          <div className="space-y-1">
            <div className="font-semibold text-foreground">AI SQL Assistant is Off</div>
            <p className="text-[11px] text-muted">
              Disabled by default for strict privacy. Enable it in Settings to connect a local
              Ollama model (zero cloud egress) or your own OpenAI-compatible API key.
            </p>
          </div>
          <Button variant="primary" size="xs" onClick={() => setSettingsOpen(true)}>
            <Settings className="h-3.5 w-3.5" />
            Configure in Settings
          </Button>
        </div>
      ) : (
        <>
          {/* Quick Actions */}
          <div className="flex flex-wrap gap-1 border-b border-border px-2.5 py-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={loading}
              onClick={() => {
                const liveSql = resolveCurrentSql();
                if (!liveSql.trim()) return;
                void sendPrompt(
                  `Explain what this ${engine} SQL query does and suggest any index or rewrite optimizations:\n\n\`\`\`sql\n${liveSql.slice(0, 4000)}\n\`\`\`${
                    explainPlan ? `\n\nExplain Plan:\n${explainPlan.slice(0, 2000)}` : ""
                  }`,
                );
              }}
            >
              <Sparkles className="h-3 w-3" />
              Explain / Optimize
            </Button>
            {lastError && (
              <Button
                variant="outline"
                size="xs"
                disabled={loading}
                onClick={() => {
                  const liveSql = resolveCurrentSql();
                  void sendPrompt(
                    `Fix this ${engine} SQL error:\nError: ${lastError}\n\nSQL:\n\`\`\`sql\n${liveSql.slice(0, 4000)}\n\`\`\``,
                  );
                }}
              >
                Fix Last Error
              </Button>
            )}
          </div>

          {/* Message History */}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
            {messages.length === 0 ? (
              <div className="rounded border border-dashed border-border p-3 text-[11px] text-muted">
                Ask in plain language, e.g.{" "}
                <em>&quot;Top 10 customers by total order amount in the last 30 days&quot;</em>.
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-md border p-2 text-[11px] ${
                    m.role === "user"
                      ? "border-primary/30 bg-primary/5 text-foreground"
                      : "border-border bg-background text-foreground"
                  }`}
                >
                  <div className="mb-1 text-[10px] font-semibold uppercase text-muted">
                    {m.role === "user" ? "You" : aiConfig.model}
                  </div>
                  <div className="whitespace-pre-wrap break-words leading-relaxed">
                    {m.content}
                  </div>
                  {m.sqlBlock && (
                    <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-border pt-1.5">
                      <Button
                        variant="primary"
                        size="xs"
                        onClick={() => onInsertSql(m.sqlBlock!)}
                      >
                        <CornerDownLeft className="h-3 w-3" />
                        Insert
                      </Button>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => onReplaceSql(m.sqlBlock!)}
                      >
                        <Replace className="h-3 w-3" />
                        Replace
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(m.sqlBlock!);
                          setCopiedId(m.id);
                          setTimeout(() => setCopiedId(null), 1500);
                        }}
                      >
                        {copiedId === m.id ? (
                          <Check className="h-3 w-3 text-success" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        Copy
                      </Button>
                    </div>
                  )}
                </div>
              ))
            )}
            {loading && (
              <div className="flex items-center gap-2 rounded border border-border bg-background p-2 text-[11px] text-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                Waiting for {aiConfig.model}...
              </div>
            )}
            {error && (
              <div className="rounded border border-danger/40 bg-danger/10 p-2 text-[11px] text-danger">
                {error}
              </div>
            )}
          </div>

          {/* Prompt Composer */}
          <div className="border-t border-border p-2">
            <div className="flex flex-col gap-1.5">
              <Textarea
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    if (!loading) void sendPrompt(prompt);
                  }
                }}
                placeholder="Describe the SQL query you need (Cmd/Ctrl+Enter to send)..."
                className="resize-none text-xs"
              />
              <div className="flex items-center justify-between">
                <span className="truncate text-[10px] text-muted">
                  {aiConfig.model}
                </span>
                {loading ? (
                  <Button variant="outline" size="xs" onClick={handleCancelRequest}>
                    <Square className="h-3 w-3" />
                    Cancel
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={!prompt.trim()}
                    onClick={() => void sendPrompt(prompt)}
                  >
                    <Send className="h-3 w-3" />
                    Send
                  </Button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
