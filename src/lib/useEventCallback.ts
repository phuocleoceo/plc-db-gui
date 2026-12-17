import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Returns a callback with a stable identity that always invokes the latest `fn`.
 * Use for event handlers passed to memoized children so they don't re-render
 * just because the parent re-rendered. Must not be called during render.
 */
export function useEventCallback<A extends unknown[], R>(
  fn: (...args: A) => R,
): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}
