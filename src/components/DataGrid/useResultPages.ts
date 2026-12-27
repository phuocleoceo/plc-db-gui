import { useCallback, useEffect, useRef, useState } from "react";
import { api, type DbValue } from "../../lib/bindings";
import { errorText } from "../../lib/format";

/** Upper bound for rows per fetched page (Rust `get_result_rows` clamps at 5000). */
const MAX_PAGE_ROWS = 500;
const MIN_PAGE_ROWS = 50;
/** Target cells per page so wide results fetch fewer rows per IPC call. */
const TARGET_PAGE_CELLS = 20_000;
/** Bound on cached cells (rows x columns) kept in the WebView heap (U-02). */
const MAX_CACHED_CELLS = 200_000;
const MIN_CACHED_PAGES = 4;
const MAX_CACHED_PAGES = 40;
/** Concurrent `get_result_rows` requests per grid. */
const MAX_INFLIGHT = 2;
/** Throttle window for page requests while the scrollbar is dragged. */
const SCROLL_THROTTLE_MS = 50;

export function pageSizeForColumns(columnCount: number): number {
  const cols = Math.max(1, columnCount);
  return Math.max(MIN_PAGE_ROWS, Math.min(MAX_PAGE_ROWS, Math.floor(TARGET_PAGE_CELLS / cols)));
}

function maxPagesFor(pageSize: number, columnCount: number): number {
  const cellsPerPage = pageSize * Math.max(1, columnCount);
  return Math.max(
    MIN_CACHED_PAGES,
    Math.min(MAX_CACHED_PAGES, Math.floor(MAX_CACHED_CELLS / cellsPerPage)),
  );
}

interface CachedPage {
  rows: DbValue[][];
  /** Rows loaded in the Rust buffer when the page was requested. */
  total: number;
}

interface PageCache {
  resultId: string | null | undefined;
  pageSize: number;
  /** Insertion order doubles as LRU order (oldest first). */
  pages: Map<number, CachedPage>;
  inflight: Set<number>;
  /** Failed requests per page, with the time of the next automatic attempt. */
  failures: Map<number, { count: number; retryAt: number }>;
}

/** Attempts per page before the user has to ask for another one. */
const MAX_PAGE_ATTEMPTS = 3;
const RETRY_BASE_MS = 400;

function emptyCache(resultId: string | null | undefined, pageSize: number): PageCache {
  return { resultId, pageSize, pages: new Map(), inflight: new Set(), failures: new Map() };
}

/**
 * Windowed LRU page cache over a Rust `ResultStore` buffer (U-02).
 * Keeps WebView RAM flat even when scrolling through 1M+ query result rows:
 * - inline rows of the `QueryResult` are served directly (no copy, no first-render gap);
 * - page size and cache size are bounded by cell count, not row count;
 * - only pages inside the visible window are fetched, at most two at a time,
 *   throttled while scrolling, and replies for a replaced result are dropped.
 */
export function useResultPages(
  resultId: string | null | undefined,
  initialRows: DbValue[][],
  totalLoaded: number,
  columnCount: number,
) {
  const pageSize = pageSizeForColumns(columnCount);
  const maxPages = maxPagesFor(pageSize, columnCount);

  const cacheRef = useRef<PageCache>(emptyCache(resultId, pageSize));
  // Reset synchronously (keyed by resultId/pageSize) so a new result never shows
  // the previous result's rows for a frame.
  if (cacheRef.current.resultId !== resultId || cacheRef.current.pageSize !== pageSize) {
    cacheRef.current = emptyCache(resultId, pageSize);
  }

  const latestRef = useRef({ resultId, initialRows, totalLoaded, maxPages });
  latestRef.current = { resultId, initialRows, totalLoaded, maxPages };

  const windowRef = useRef<{ first: number; last: number } | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [, setVersion] = useState(0);
  const [failure, setFailure] = useState<{ resultId: string; message: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (throttleTimerRef.current) clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    };
  }, []);

  const pump = useCallback(() => {
    const cache = cacheRef.current;
    const { resultId: rid, initialRows: inline, totalLoaded: total } = latestRef.current;
    const win = windowRef.current;
    if (!rid || !win || total <= 0) return;

    const size = cache.pageSize;
    const firstPage = Math.floor(Math.max(0, win.first) / size);
    const lastPage = Math.floor(Math.min(total - 1, Math.max(0, win.last)) / size);

    for (let p = firstPage; p <= lastPage; p += 1) {
      // Fully covered by inline rows: nothing to fetch.
      if ((p + 1) * size <= inline.length) continue;
      const hit = cache.pages.get(p);
      // A page that was only partly filled is stale once "Load more" added rows; its
      // rows stay visible until the refetch replaces it.
      if (hit && (hit.rows.length >= size || hit.total === total)) {
        // Touch LRU order
        cache.pages.delete(p);
        cache.pages.set(p, hit);
        continue;
      }
      if (cache.inflight.has(p)) continue;
      const failed = cache.failures.get(p);
      if (failed && (failed.count >= MAX_PAGE_ATTEMPTS || Date.now() < failed.retryAt)) continue;
      if (cache.inflight.size >= MAX_INFLIGHT) break;

      cache.inflight.add(p);
      void api
        .getResultRows(rid, p * size, size)
        .then((res) => {
          // Drop stale replies for a replaced/released result.
          if (!mountedRef.current || cacheRef.current !== cache) return;
          cache.pages.set(p, { rows: res.rows, total });
          cache.failures.delete(p);
          // Evict least-recently-used pages, never the ones currently on screen.
          const visible = windowRef.current;
          const visFirst = visible ? Math.floor(visible.first / size) : -1;
          const visLast = visible ? Math.floor(visible.last / size) : -1;
          const limit = latestRef.current.maxPages;
          for (const key of Array.from(cache.pages.keys())) {
            if (cache.pages.size <= limit) break;
            if (key >= visFirst && key <= visLast) continue;
            cache.pages.delete(key);
          }
          setVersion((v) => v + 1);
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || cacheRef.current !== cache) return;
          const count = (cache.failures.get(p)?.count ?? 0) + 1;
          const delay = RETRY_BASE_MS * 2 ** (count - 1);
          cache.failures.set(p, { count, retryAt: Date.now() + delay });
          if (count >= MAX_PAGE_ATTEMPTS) {
            setFailure({ resultId: rid, message: errorText(err) });
          } else {
            setTimeout(() => {
              if (mountedRef.current && cacheRef.current === cache) pump();
            }, delay + 10);
          }
        })
        .finally(() => {
          cache.inflight.delete(p);
          if (mountedRef.current && cacheRef.current === cache) pump();
        });
    }
  }, []);

  /** Declares the visible existing-row window; fetching is throttled while scrolling. */
  const ensureRangeLoaded = useCallback(
    (firstRow: number, lastRow: number) => {
      if (!latestRef.current.resultId) return;
      windowRef.current = { first: firstRow, last: Math.max(firstRow, lastRow) };
      if (throttleTimerRef.current) return;
      pump();
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        pump();
      }, SCROLL_THROTTLE_MS);
    },
    [pump],
  );

  const retry = useCallback(() => {
    cacheRef.current.failures.clear();
    setFailure(null);
    pump();
  }, [pump]);

  // Never fetches during render: returns `undefined` for rows whose page isn't cached yet.
  const getRow = useCallback(
    (rowIndex: number): DbValue[] | undefined => {
      if (rowIndex < initialRows.length || !resultId) return initialRows[rowIndex];
      const cache = cacheRef.current;
      const page = cache.pages.get(Math.floor(rowIndex / cache.pageSize));
      return page?.rows[rowIndex % cache.pageSize];
    },
    // `pageSize` re-keys the cache, so the callback must change with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resultId, initialRows, pageSize],
  );

  /** Why rows on screen could not be loaded, once automatic attempts ran out. */
  const loadError = failure && failure.resultId === resultId ? failure.message : null;
  return { getRow, ensureRangeLoaded, loadError, retry };
}
