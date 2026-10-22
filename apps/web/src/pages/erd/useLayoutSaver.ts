import { useCallback, useEffect, useRef } from "react";
import type { LayoutPatch } from "@gptdba/core";

/** Merges later patches into the pending one (per node key; the viewport is replaced). */
export function mergePatch(a: LayoutPatch, b: LayoutPatch): LayoutPatch {
  const out: LayoutPatch = {};
  const positions = { ...a.positions, ...b.positions };
  const expanded = { ...a.expanded, ...b.expanded };
  if (Object.keys(positions).length > 0) {
    out.positions = positions;
  }
  if (Object.keys(expanded).length > 0) {
    out.expanded = expanded;
  }
  if (b.viewport !== undefined) {
    out.viewport = b.viewport;
  } else if (a.viewport !== undefined) {
    out.viewport = a.viewport;
  }
  return out;
}

/**
 * Debounced layout saves: `queue` collects only what changed; the request goes out `delayMs` after the last change,
 * and a pending one is flushed when the screen goes away (tab switch or close) so nothing is lost.
 * Pass `undefined` for `save` when the viewer must not persist (non-owner, ad-hoc view).
 */
export function useLayoutSaver(save: ((patch: LayoutPatch) => unknown) | undefined, delayMs: number): (patch: LayoutPatch) => void {
  const saveRef = useRef(save);
  saveRef.current = save;
  const pending = useRef<LayoutPatch>({});
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flush = useCallback(() => {
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
    const patch = pending.current;
    pending.current = {};
    if (Object.keys(patch).length > 0) {
      void saveRef.current?.(patch);
    }
  }, []);

  useEffect(() => flush, [flush]);

  return useCallback(
    (patch: LayoutPatch) => {
      if (!saveRef.current) {
        return;
      }
      pending.current = mergePatch(pending.current, patch);
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
      }
      timer.current = setTimeout(flush, delayMs);
    },
    [flush, delayMs],
  );
}
