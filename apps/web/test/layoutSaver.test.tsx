// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mergePatch, useLayoutSaver } from "../src/pages/erd/useLayoutSaver";

describe("mergePatch", () => {
  it("merges per node key and replaces the viewport", () => {
    expect(mergePatch({ positions: { a: { x: 1, y: 1 } }, viewport: { x: 0, y: 0, zoom: 1 } }, { positions: { a: { x: 2, y: 2 }, b: { x: 3, y: 3 } }, expanded: { a: true } })).toEqual({
      positions: { a: { x: 2, y: 2 }, b: { x: 3, y: 3 } },
      expanded: { a: true },
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    expect(mergePatch({}, {})).toEqual({});
  });
});

describe("useLayoutSaver", () => {
  it("saves once after the delay, only with what changed", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const { result } = renderHook(() => useLayoutSaver(save, 1000));
    result.current({ positions: { a: { x: 1, y: 1 } } });
    vi.advanceTimersByTime(900);
    result.current({ expanded: { b: false } });
    vi.advanceTimersByTime(900);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ positions: { a: { x: 1, y: 1 } }, expanded: { b: false } });
    vi.useRealTimers();
  });

  it("does nothing without a save function (non-owner)", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useLayoutSaver(undefined, 10));
    result.current({ positions: { a: { x: 1, y: 1 } } });
    vi.advanceTimersByTime(100);
    vi.useRealTimers();
  });

  it("flushes on unmount", () => {
    const save = vi.fn();
    const { result, unmount } = renderHook(() => useLayoutSaver(save, 100000));
    result.current({ viewport: { x: 1, y: 2, zoom: 1 } });
    unmount();
    expect(save).toHaveBeenCalledWith({ viewport: { x: 1, y: 2, zoom: 1 } });
  });
});
