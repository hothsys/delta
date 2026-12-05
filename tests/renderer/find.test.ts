import { describe, expect, it } from "vitest";
import { findMatches, findOccurrences } from "../../src/renderer/src/model/find";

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

  it("follows the count after an in-place edit of a matched line", () => {
    // The editor edits lines in place and bumps a version instead; the find memos
    // recompute on the version, so the count must follow the edited text. Hiral's
    // report: the count stayed at the old value after an inline edit.
    const lines = ["one fish", "two fish", "red fish"];
    expect(findMatches(lines, "fish")).toHaveLength(3);
    lines[1] = "two birds";
    expect(findMatches(lines, "fish")).toHaveLength(2);
  });

  it("follows the count when an edit adds a match", () => {
    const lines = ["one fish", "two birds"];
    expect(findMatches(lines, "fish")).toHaveLength(1);
    lines[1] = "two fish";
    expect(findMatches(lines, "fish")).toHaveLength(2);
  });
});
