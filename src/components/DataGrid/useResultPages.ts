import { useCallback, useEffect, useRef, useState } from "react";
import { api, type DbValue } from "../../lib/bindings";

export const RESULT_PAGE_SIZE = 500;
const MAX_CACHED_PAGES = 20; // 20 x 500 = 10k rows max in JS heap (U-02)

/**
 * Windowed LRU page cache over a Rust `ResultStore` buffer (U-02).
 * Keeps WebView RAM flat even when scrolling through 1M+ query result rows.
 */
export function useResultPages(
  resultId: string | null | undefined,
  initialRows: DbValue[][],
  totalLoaded: number,
) {
  const cacheRef = useRef<Map<number, DbValue[][]>>(new Map());
  const inflightRef = useRef<Set<number>>(new Set());
  const [, setVersion] = useState(0);

  // Seed page 0 from initial inline rows whenever resultId or initialRows change
  useEffect(() => {
    const map = new Map<number, DbValue[][]>();
    if (initialRows.length > 0) {
      for (let offset = 0; offset < initialRows.length; offset += RESULT_PAGE_SIZE) {
        const pageIdx = Math.floor(offset / RESULT_PAGE_SIZE);
        map.set(pageIdx, initialRows.slice(offset, offset + RESULT_PAGE_SIZE));
      }
    }
    cacheRef.current = map;
    inflightRef.current.clear();
    setVersion((v) => v + 1);
  }, [resultId, initialRows]);

  const ensureRowLoaded = useCallback(
    (rowIndex: number) => {
      if (!resultId || rowIndex < 0 || rowIndex >= totalLoaded) return;
      const pageIdx = Math.floor(rowIndex / RESULT_PAGE_SIZE);
      const cache = cacheRef.current;
      if (cache.has(pageIdx)) {
        // Touch LRU order
        const hit = cache.get(pageIdx)!;
        cache.delete(pageIdx);
        cache.set(pageIdx, hit);
        return;
      }
      if (inflightRef.current.has(pageIdx)) return;

      inflightRef.current.add(pageIdx);
      const offset = pageIdx * RESULT_PAGE_SIZE;
      void api
        .getResultRows(resultId, offset, RESULT_PAGE_SIZE)
        .then((res) => {
          const c = cacheRef.current;
          c.set(pageIdx, res.rows);
          while (c.size > MAX_CACHED_PAGES) {
            const oldestKey = c.keys().next().value;
            if (oldestKey === undefined) break;
            c.delete(oldestKey);
          }
          setVersion((v) => v + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          inflightRef.current.delete(pageIdx);
        });
    },
    [resultId, totalLoaded],
  );

  const getRow = useCallback(
    (rowIndex: number): DbValue[] | undefined => {
      if (!resultId) return initialRows[rowIndex];
      const pageIdx = Math.floor(rowIndex / RESULT_PAGE_SIZE);
      const page = cacheRef.current.get(pageIdx);
      if (!page) {
        ensureRowLoaded(rowIndex);
        return undefined;
      }
      return page[rowIndex % RESULT_PAGE_SIZE];
    },
    [resultId, initialRows, ensureRowLoaded],
  );

  return { getRow, ensureRowLoaded };
}
