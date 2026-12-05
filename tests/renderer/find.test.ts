// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useFind } from "../../src/renderer/src/components/useFind";
import { findMatches, findOccurrences } from "../../src/renderer/src/model/find";
import type { RowModel, Side } from "../../src/renderer/src/model/rowModel";

describe("findOccurrences", () => {
  it("finds every non-overlapping occurrence in a line", () => {
    expect(findOccurrences("banana bandana", "ana")).toEqual([
      { start: 1, end: 4 },
      { start: 11, end: 14 },
    ]);
  });

  it("matches case-insensitively", () => {
    expect(findOccurrences("Hello HELLO hello", "hello")).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ]);
  });

  it("does not overlap matches", () => {
    // "aa" in "aaa" matches once, at the start; the tail is not a second match.
    expect(findOccurrences("aaa", "aa")).toEqual([{ start: 0, end: 2 }]);
  });

  it("returns nothing for an empty query or no match", () => {
    expect(findOccurrences("hello", "")).toEqual([]);
    expect(findOccurrences("hello", "z")).toEqual([]);
  });
});

describe("findMatches", () => {
  it("returns matches in document order", () => {
    expect(findMatches(["one fish", "two fish", "red fish"], "fish")).toEqual([
      { line: 0, start: 4, end: 8 },
      { line: 1, start: 4, end: 8 },
      { line: 2, start: 4, end: 8 },
    ]);
  });

  it("returns nothing for an empty query", () => {
    expect(findMatches(["one", "two"], "")).toEqual([]);
  });
});

/**
 * Hook options with stable identities, like DiffView's: one row per line on each side,
 * so a line's row is itself. The lines array is edited in place; only the versions
 * string changes, which is what has to tell the hook's memos the text changed.
 */
function hookProps(lines: string[]) {
  const index = (n: number) => Int32Array.from({ length: n }, (_, i) => i);
  const rows: RowModel = {
    count: lines.length,
    a: index(lines.length),
    b: index(lines.length),
    kind: new Uint8Array(lines.length),
    blockStart: new Int32Array([0]),
    aRowStart: new Int32Array([0]),
    aRowEnd: new Int32Array([lines.length]),
    bRowStart: new Int32Array([0]),
    bRowEnd: new Int32Array([lines.length]),
    aRow: index(lines.length),
    bRow: index(lines.length),
  };
  return {
    query: "fish",
    linesOf: () => lines,
    rows,
    active: "a" as const,
    rowOfLine: (_side: Side, line: number) => line,
    select: vi.fn(),
  };
}

describe("useFind", () => {
  it("follows the count after an in-place edit of a matched line", () => {
    const lines = ["one fish", "two fish", "red fish"];
    const props = hookProps(lines);
    const { result, rerender } = renderHook(
      ({ versions }: { versions: string }) => useFind({ ...props, versions }),
      { initialProps: { versions: "1:1" } },
    );
    expect(result.current.total).toBe(3);
    expect(result.current.rangesOf.a.has(1)).toBe(true);
    lines[1] = "two birds";
    rerender({ versions: "2:1" });
    expect(result.current.total).toBe(2);
    expect(result.current.rangesOf.a.has(1)).toBe(false);
  });

  it("follows the count when an edit adds a match", () => {
    const lines = ["one fish", "two birds"];
    const props = hookProps(lines);
    const { result, rerender } = renderHook(
      ({ versions }: { versions: string }) => useFind({ ...props, versions }),
      { initialProps: { versions: "1:1" } },
    );
    expect(result.current.total).toBe(1);
    lines[1] = "two fish";
    rerender({ versions: "2:1" });
    expect(result.current.total).toBe(2);
  });
});
