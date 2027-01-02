import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerWorkspaceSessionLookup,
  useWorkspaceStore,
} from "./useWorkspaceStore";

describe("useWorkspaceStore tab persistence (P0-07)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    });
    useWorkspaceStore.setState({
      tabs: [],
      sqlByTab: {},
      activeTabId: null,
      splitTabId: null,
      closedTabs: [],
      lruTabIds: [],
    });
  });

  it("preserves persisted tabs of disconnected connections when updating another connection", () => {
    let sessions: Record<string, { sessionId: string; connectionId: string }> = {
      "sess-a": { sessionId: "sess-a", connectionId: "conn-a" },
      "sess-b": { sessionId: "sess-b", connectionId: "conn-b" },
    };
    registerWorkspaceSessionLookup(() => sessions);

    const store = useWorkspaceStore.getState();
    store.openTableTab({
      sessionId: "sess-a",
      connectionId: "conn-a",
      schema: "public",
      table: "users",
    });
    store.openTableTab({
      sessionId: "sess-b",
      connectionId: "conn-b",
      schema: "public",
      table: "orders",
    });
    vi.advanceTimersByTime(600);

    // Disconnect conn-b (closing its tabs) while conn-a stays open
    sessions = { "sess-a": { sessionId: "sess-a", connectionId: "conn-a" } };
    useWorkspaceStore.getState().closeTabsForSession("sess-b");
    vi.advanceTimersByTime(600);

    const savedRaw = window.localStorage.getItem("plc-db-gui:workspace-tabs");
    expect(savedRaw).toBeTruthy();
    const parsed = JSON.parse(savedRaw!) as Record<string, Array<{ table?: string }>>;
    expect(parsed["conn-a"]?.map((t) => t.table)).toEqual(["users"]);
    expect(parsed["conn-b"]?.map((t) => t.table)).toEqual(["orders"]);
  });
});
