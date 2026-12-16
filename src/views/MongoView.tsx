import { Braces, Folder, Plus, RefreshCw, Save, Table2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { Button, Input, Textarea } from "../components/ui/primitives";
import { api, type MongoCollectionInfo } from "../lib/bindings";
import { useUiStore } from "../stores/useUiStore";
import type { WorkspaceTab } from "../stores/useWorkspaceStore";

export function MongoView({ tab }: { tab: WorkspaceTab }) {
  const setStatusMessage = useUiStore((s) => s.setStatusMessage);
  const database = tab.database ?? "admin";

  const [collections, setCollections] = useState<MongoCollectionInfo[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string | null>(null);
  const [filterJson, setFilterJson] = useState("{}");
  const [viewMode, setViewMode] = useState<"json" | "table">("json");
  const [documents, setDocuments] = useState<string[]>([]);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [newDocJson, setNewDocJson] = useState('{\n  "name": "example"\n}');
  const [inserting, setInserting] = useState(false);

  const errorText = (err: unknown) =>
    typeof err === "object" && err && "message" in err ? String(err.message) : String(err);

  // Does not depend on the selected collection: picking a collection must not
  // re-list (and re-count) every collection in the database.
  const loadCollections = useCallback(async () => {
    try {
      const list = await api.mongoListCollections(tab.sessionId, database);
      setCollections(list);
      setSelectedCollection((cur) => cur ?? list[0]?.name ?? null);
    } catch (err) {
      setStatusMessage(`Failed to list collections: ${errorText(err)}`);
    }
  }, [tab.sessionId, database, setStatusMessage]);

  // The filter is read through a ref so typing in the box does not fire a
  // find + count per keystroke (half-typed JSON also used to throw); queries
  // run on collection change, Enter and the Find button.
  const filterRef = useRef(filterJson);
  filterRef.current = filterJson;
  const loadSeq = useRef(0);

  const loadDocuments = useCallback(async () => {
    if (!selectedCollection) return;
    const seq = ++loadSeq.current;
    try {
      const page = await api.mongoFindDocuments(tab.sessionId, {
        database,
        collection: selectedCollection,
        filterJson: filterRef.current,
        sortJson: null,
        limit: 50,
        skip: 0,
      });
      if (seq !== loadSeq.current) return; // a newer request superseded this one
      setDocuments(page.documents);
      setStatusMessage(
        `${database}.${selectedCollection}: ${page.documents.length} docs (${page.elapsedMs}ms)`,
      );
    } catch (err) {
      if (seq === loadSeq.current) setStatusMessage(`Find failed: ${errorText(err)}`);
    }
  }, [tab.sessionId, database, selectedCollection, setStatusMessage]);

  useEffect(() => {
    void loadCollections();
  }, [loadCollections]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const extractIdFilter = (docJson: string): string => {
    const parsed = JSON.parse(docJson) as { _id?: unknown };
    return JSON.stringify({ _id: parsed._id });
  };

  const handleSaveEdit = async (originalDoc: string) => {
    if (!selectedCollection) return;
    const idJson = extractIdFilter(originalDoc);
    await api.mongoReplaceDocument(tab.sessionId, database, selectedCollection, idJson, editDraft);
    setEditingIndex(null);
    await loadDocuments();
  };

  const handleDeleteDoc = async (docJson: string) => {
    if (!selectedCollection) return;
    const idJson = extractIdFilter(docJson);
    await api.mongoDeleteDocument(tab.sessionId, database, selectedCollection, idJson);
    await loadDocuments();
  };

  const handleInsertDoc = async () => {
    if (!selectedCollection) return;
    await api.mongoInsertDocument(tab.sessionId, database, selectedCollection, newDocJson);
    setInserting(false);
    await loadDocuments();
  };

  return (
    <div className="h-full bg-background text-xs">
      <PanelGroup direction="horizontal">
        <Panel defaultSize={22} minSize={16}>
          <div className="flex h-full flex-col border-r border-border bg-surface">
            <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
              <span className="font-semibold text-foreground">{database}</span>
              <Button variant="ghost" size="xs" onClick={() => void loadCollections()}>
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
              {collections.map((c) => (
                <div
                  key={c.name}
                  onClick={() => setSelectedCollection(c.name)}
                  className={`flex cursor-pointer items-center justify-between rounded px-2 py-1.5 ${
                    selectedCollection === c.name
                      ? "bg-primary/15 text-primary font-semibold"
                      : "hover:bg-surface-muted text-foreground"
                  }`}
                >
                  <span className="flex items-center gap-1.5 truncate">
                    <Folder className="h-3.5 w-3.5 text-emerald-500" />
                    {c.name}
                  </span>
                  {c.documentCount != null && (
                    <span className="text-[10px] text-muted">{c.documentCount}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </Panel>

        <PanelResizeHandle className="w-1 bg-border hover:bg-primary/60" />

        <Panel minSize={50}>
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-2 border-b border-border bg-surface px-3 py-1.5">
              <span className="font-medium text-muted">Filter JSON:</span>
              <Input
                value={filterJson}
                onChange={(e) => setFilterJson(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void loadDocuments();
                }}
                className="flex-1 font-mono"
                placeholder='{"status": "active"}'
              />
              <Button variant="primary" size="xs" onClick={() => void loadDocuments()}>
                Find
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => setViewMode(viewMode === "json" ? "table" : "json")}
              >
                {viewMode === "json" ? (
                  <>
                    <Table2 className="h-3.5 w-3.5" /> Table
                  </>
                ) : (
                  <>
                    <Braces className="h-3.5 w-3.5" /> JSON
                  </>
                )}
              </Button>
              <Button variant="outline" size="xs" onClick={() => setInserting((v) => !v)}>
                <Plus className="h-3.5 w-3.5" /> Insert
              </Button>
            </div>

            {inserting && (
              <div className="border-b border-border bg-surface p-3 space-y-2">
                <div className="font-semibold">Insert New Document</div>
                <Textarea
                  value={newDocJson}
                  onChange={(e) => setNewDocJson(e.target.value)}
                  rows={5}
                  className="font-mono"
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="xs" onClick={() => setInserting(false)}>
                    Cancel
                  </Button>
                  <Button variant="primary" size="xs" onClick={handleInsertDoc}>
                    Insert Document
                  </Button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-auto p-3 space-y-2.5">
              {documents.map((doc, idx) => (
                <div key={idx} className="rounded border border-border bg-surface p-2.5">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted">
                    <span>Document #{idx + 1}</span>
                    <div className="flex gap-1.5">
                      {editingIndex === idx ? (
                        <>
                          <Button variant="ghost" size="xs" onClick={() => setEditingIndex(null)}>
                            Cancel
                          </Button>
                          <Button variant="primary" size="xs" onClick={() => void handleSaveEdit(doc)}>
                            <Save className="h-3 w-3" /> Save
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => {
                              setEditingIndex(idx);
                              setEditDraft(doc);
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => void handleDeleteDoc(doc)}
                          >
                            <Trash2 className="h-3 w-3 text-danger" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  {editingIndex === idx ? (
                    <Textarea
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      rows={8}
                      className="border-primary font-mono"
                    />
                  ) : (
                    <pre className="overflow-x-auto font-mono text-xs text-foreground">{doc}</pre>
                  )}
                </div>
              ))}
            </div>
          </div>
        </Panel>
      </PanelGroup>
    </div>
  );
}
