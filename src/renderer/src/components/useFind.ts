import { useEffect, useMemo, useRef, useState } from "react";
import type { Range } from "../../../engine";
import { log } from "../log";
import { type FindMatch, findMatches, findOccurrences } from "../model/find";
import type { OverviewSide } from "../model/overview";
import type { RowModel, Side } from "../model/rowModel";
import { caretAt, type Selection } from "../model/textEdit";

export interface UseFindOptions {
  query: string;
  /** Set while the view can't be searched (Prettify is on): no matches, field disabled. */
  disabled?: boolean;
  linesOf: (side: Side) => readonly string[];
  rows: RowModel;
  /**
   * `${a.version}:${b.version}`: lines are edited in place, so this is what tells the
   * memos the text changed. Without it the count and highlights go stale after an edit.
   */
  versions: string;
  /** The side the user last worked in: the search runs over its lines. */
  active: Side;
  rowOfLine: (side: Side, line: number) => number;
  select: (side: Side, s: Selection, opts?: { reveal?: boolean; keepGoal?: boolean }) => void;
  /**
   * The match the caret is on, as "2 of 5", while there is one (null when the query is
   * empty, disabled, or has no matches).
   */
  onPositionChange?: (position: { index: number; total: number } | null) => void;
}

/** Everything DiffView needs to search the open diff. */
export interface UseFind {
  /** Matches on the active side, in document order. */
  total: number;
  /** Match ranges per side, keyed by line: the active side's matches, and the same query's
   * occurrences in the paired line on the other side, so both panes highlight together. */
  rangesOf: Record<Side, ReadonlyMap<number, Range[]>>;
  /** The match the caret is on, on the active side only (null elsewhere). */
  currentOf: Record<Side, FindMatch | null>;
  /** Rows with a match, per side, for the overview marks. */
  findMarks: { row: number; side: OverviewSide }[];
  /** Row of the match the caret is on, or -1. */
  currentRow: number;
  /** Jumps to the next (1) or previous (-1) match, wrapping around. */
  goToFind: (direction: 1 | -1) => void;
}

/**
 * Find in the open diff. The search runs over the active pane's lines; matches highlight
 * in both panes (the query's occurrences in the paired line on the other side), and
 * navigation moves the caret on the active side with the selection hook's reveal, so the
 * jump scrolls exactly like a keyboard move. Find is read-only: it moves the caret and
 * scrolls, never edits.
 */
export function useFind(options: UseFindOptions): UseFind {
  const { query, disabled, linesOf, rows, versions, active, rowOfLine } = options;

  const matches = useMemo(() => {
    // Lines are edited in place, so the versions are what tell this memo the text changed.
    void versions;
    return disabled || query === "" ? [] : findMatches(linesOf(active), query);
  }, [linesOf, active, query, disabled, versions]);

  // The paired line on the other side of a matched row: its occurrences of the query, so
  // the same string highlights on both sides (equal rows line up; modified rows may differ).
  const rangesOf = useMemo(() => {
    // Lines are edited in place, so the versions are what tell this memo the text changed.
    void versions;
    const out: Record<Side, Map<number, Range[]>> = { a: new Map(), b: new Map() };
    if (disabled || query === "") return out;
    const sides: Side[] = ["a", "b"];
    for (const m of matches) {
      const row = rowOfLine(active, m.line);
      for (const side of sides) {
        const line = (side === "a" ? rows.a : rows.b)[row];
        if (line < 0) continue;
        const found = findOccurrences(linesOf(side)[line], query);
        if (found.length > 0) out[side].set(line, found);
      }
    }
    return out;
  }, [matches, rows, rowOfLine, linesOf, query, disabled, active, versions]);

  /** Index of the match the caret is on, or -1 when there is none. */
  const [current, setCurrent] = useState(-1);
  const currentMatch = current >= 0 ? matches[current] : null;

  // Typing jumps to the first match. A re-diff or an edit keeps the current match where it
  // still exists instead of yanking the caret back to the top.
  const selectRef = useRef(options.select);
  selectRef.current = options.select;
  const prevQuery = useRef(query);
  useEffect(() => {
    const queryChanged = prevQuery.current !== query;
    prevQuery.current = query;
    if (disabled || query === "" || matches.length === 0) {
      setCurrent(-1);
      return;
    }
    if (!queryChanged) {
      setCurrent((c) => Math.min(Math.max(c, 0), matches.length - 1));
      return;
    }
    setCurrent(0);
    const m = matches[0];
    selectRef.current(active, caretAt({ line: m.line, col: m.start }), { reveal: true });
  }, [query, disabled, matches, active]);

  const { onPositionChange } = options;
  useEffect(
    () => onPositionChange?.(current >= 0 ? { index: current + 1, total: matches.length } : null),
    [current, matches.length, onPositionChange],
  );
  useEffect(() => () => onPositionChange?.(null), [onPositionChange]);

  const goToFind = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    const next =
      current < 0
        ? direction === 1
          ? 0
          : matches.length - 1
        : (current + direction + matches.length) % matches.length;
    setCurrent(next);
    const m = matches[next];
    log.info("view", direction === 1 ? "Find next match" : "Find previous match", {
      line: m.line + 1,
    });
    options.select(active, caretAt({ line: m.line, col: m.start }), { reveal: true });
  };

  const currentOf: Record<Side, FindMatch | null> = {
    a: active === "a" ? currentMatch : null,
    b: active === "b" ? currentMatch : null,
  };
  const findMarks = useMemo(() => {
    const marks: { row: number; side: OverviewSide }[] = [];
    (["a", "b"] as Side[]).forEach((side) => {
      for (const line of rangesOf[side].keys()) marks.push({ row: rowOfLine(side, line), side });
    });
    return marks.sort((x, y) => x.row - y.row);
  }, [rangesOf, rowOfLine]);
  const currentRow = currentMatch ? rowOfLine(active, currentMatch.line) : -1;

  return {
    total: matches.length,
    rangesOf,
    currentOf,
    findMarks,
    currentRow,
    goToFind,
  };
}
