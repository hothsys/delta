import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DiffBlock } from "../../../engine";
import { log } from "../log";
import { scrollTopForRow } from "../model/overview";
import type { RowModel, Side } from "../model/rowModel";
import {
  caretAt,
  clampPos,
  type EditOp,
  isCaret,
  ordered,
  type Pos,
  replaceRange,
  type Selection,
  visualColumn,
} from "../model/textEdit";
import type { Docs, EditMeta } from "../useComparison";
import { ROW_HEIGHT, TAB_SIZE } from "./layout";
import type { ScrollSync } from "./useScrollSync";

/** What undo and redo did: the side and edit they applied, and the selection they remembered. */
export interface UndoResult {
  side: Side;
  selection: Selection;
  op: EditOp;
}

export interface SelectionEditingOptions {
  docs: Docs;
  rows: RowModel;
  blocks: readonly DiffBlock[];
  /**
   * Set while the view can't be edited (Prettify is on). The guard lives here, in the edit
   * operations, so keyboard and pointer handlers never re-check it and Prettify behavior
   * cannot drift between them.
   */
  readOnly?: string;
  onEdit: (side: Side, op: EditOp, meta: EditMeta) => void;
  onUndo: () => UndoResult | null;
  /** Undo for one side only (the Undo button in each header). */
  onUndoSide: (side: Side) => UndoResult | null;
  onRedo: () => UndoResult | null;
  /**
   * Which difference navigation last moved to (or a click last selected), as "2 of 5".
   * Clicking into a pane to focus or inspect keeps it; only a new diff clears it.
   */
  onLandedChange?: (position: { index: number; total: number } | null) => void;
  /** Scroll sync, consumed for caret-into-view on moves and edits, never the reverse. */
  scroll: Pick<ScrollSync, "refs" | "setLeader" | "scrollTo" | "scrollLeftTo">;
  /** Distance from the pane's left edge to the first text column, in pixels. */
  textLeft: number;
  /** Width of one character, in pixels. */
  charWidth: number;
}

type SelectOptions = {
  reveal?: boolean;
  keepGoal?: boolean;
  /** A pointer click dismisses a jump only if it selects a different pane or line. */
  clearLandingOnMove?: boolean;
};

/** Everything DiffView needs to own the caret, the selections and text editing. */
export interface SelectionEditing {
  inputs: Record<Side, RefObject<HTMLTextAreaElement | null>>;
  /** The side the user last worked in. */
  active: Side;
  setActive: (side: Side) => void;
  focused: boolean;
  focusPane: (side: Side) => void;
  blurPane: () => void;
  /** The selection as the editor sees it: clamped, since edits elsewhere can invalidate it. */
  selOf: (side: Side) => Selection;
  select: (side: Side, s: Selection, opts?: SelectOptions) => void;
  selectAll: () => void;
  rowOfLine: (side: Side, line: number) => number;
  /**
   * Display column that vertical movement tries to keep, like any text editor. Owned here,
   * used by keyboard movement until that moves out of DiffView.
   */
  goalColumn: RefObject<number | null>;
  /**
   * True while an IME composition is in progress. Owned here, used by the keyboard and
   * input handlers until those move out of DiffView.
   */
  composing: RefObject<boolean>;
  /** Replaces the active side's selection with `text`. */
  insert: (text: string, group?: string) => void;
  /** Deletes the selection, or the text between the caret and `target` when there is none. */
  deleteTo: (target: (head: Pos, lines: readonly string[]) => Pos, group: string) => void;
  undoRedo: (which: "undo" | "redo" | Side) => void;
  /** Jumps to the next or previous change block relative to the caret on the active side. */
  goToDifference: (direction: 1 | -1) => void;
  /**
   * The difference F7 or the toolbar arrows moved to, outlined in both panes (with a flash
   * on arrival) so it's obvious where it is.
   */
  landedRows: { first: number; last: number; flash: number } | null;
}

/**
 * Selection and editing: the caret, the selections, undo and redo, and the F7 navigation
 * state. This hook owns EditMeta: insert and delete produce the { before, after, group }
 * that undo and redo later replay to restore selections, so the metadata always comes
 * from the clamped selection, never raw state. Merge stays in DiffView for its own
 * concern and reads the caret through selOf, read-only.
 */
export function useSelectionEditing(options: SelectionEditingOptions): SelectionEditing {
  const { docs, rows, blocks, readOnly, onEdit, scroll, textLeft, charWidth: cw } = options;
  const linesOf = (side: Side) => docs[side].lines;

  const inputA = useRef<HTMLTextAreaElement>(null);
  const inputB = useRef<HTMLTextAreaElement>(null);
  /** One stable record for both input refs, so effects and callbacks can depend on it. */
  const inputs = useMemo(() => ({ a: inputA, b: inputB }), []);

  const [selections, setSelections] = useState<Record<Side, Selection>>({
    a: caretAt({ line: 0, col: 0 }),
    b: caretAt({ line: 0, col: 0 }),
  });
  const [active, setActive] = useState<Side>("a");
  const [focused, setFocused] = useState(false);
  /** Display column that vertical movement tries to keep, like any text editor. */
  const goalColumn = useRef<number | null>(null);
  const reveal = useRef(false);
  const composing = useRef(false);
  /** Where the last F7/Shift+F7 put the caret, and the row of the change it went to. */
  const lastJump = useRef<{ side: Side; line: number; row: number } | null>(null);

  /**
   * The difference F7 or the toolbar arrows moved to, outlined in both panes (with a flash on
   * arrival) so it's obvious where it is. It stays while the caret is where the jump put it;
   * clicking elsewhere, typing or a re-diff clears it. `flash` restarts the animation.
   */
  const [landed, setLanded] = useState<{
    block: number;
    side: Side;
    line: number;
    flash: number;
  } | null>(null);
  /**
   * The difference the toolbar counts ("4 of 38"). Separate from the landed outline:
   * clicking into a pane dismisses the outline, but the count stays until navigation
   * moves, a click selects another difference, or a new diff replaces the blocks.
   */
  const [diffBlock, setDiffBlock] = useState<number | null>(null);

  // Selections can point past the end after edits elsewhere; always read them clamped.
  // This is the only accessor: keyboard and pointer consumers must use it, never raw state.
  const selOf = (side: Side): Selection => {
    const lines = linesOf(side);
    const s = selections[side];
    return { anchor: clampPos(lines, s.anchor), head: clampPos(lines, s.head) };
  };

  const select = (side: Side, s: Selection, opts: SelectOptions = {}) => {
    if (!opts.keepGoal) goalColumn.current = null;
    if (opts.reveal) reveal.current = true;
    if (opts.clearLandingOnMove) {
      setLanded((prev) =>
        prev && (prev.side !== side || prev.line !== s.head.line) ? null : prev,
      );
      // A click on another difference moves the count to it; a click anywhere else
      // (focusing the pane, inspecting equal text) keeps the current position.
      const inv = side === "a" ? rows.aRow : rows.bRow;
      const row = inv.length ? inv[Math.min(s.head.line, inv.length - 1)] : -1;
      for (let i = 0; i < blocks.length; i++) {
        const end = i + 1 < blocks.length ? rows.blockStart[i + 1] : rows.count;
        if (row >= rows.blockStart[i] && row < end) {
          if (blocks[i].kind !== "equal" && blocks[i].kind !== "unimportant") setDiffBlock(i);
          break;
        }
      }
    }
    setSelections((prev) => ({ ...prev, [side]: s }));
  };

  const rowOfLine = useCallback(
    (side: Side, line: number): number => {
      const inv = side === "a" ? rows.aRow : rows.bRow;
      return inv.length ? inv[Math.min(line, inv.length - 1)] : 0;
    },
    [rows],
  );

  const selectAll = () => {
    const lines = linesOf(active);
    const last = Math.max(0, lines.length - 1);
    select(active, {
      anchor: { line: 0, col: 0 },
      head: clampPos(lines, { line: last, col: Infinity }),
    });
  };

  const focusPane = (side: Side) => {
    setActive(side);
    setFocused(true);
  };
  const blurPane = () => setFocused(false);

  // Scroll the caret into view after keyboard moves and edits.
  useLayoutEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    const el = scroll.refs[active].current;
    if (!el) return;
    const head = selOf(active).head;
    scroll.setLeader(active);
    const top = rowOfLine(active, head.line) * ROW_HEIGHT;
    if (top < el.scrollTop) scroll.scrollTo(top);
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight)
      scroll.scrollTo(top + ROW_HEIGHT - el.clientHeight);
    const x = textLeft + visualColumn(linesOf(active)[head.line] ?? "", head.col, TAB_SIZE) * cw;
    const margin = 4 * cw;
    if (x < el.scrollLeft + textLeft) scroll.scrollLeftTo(Math.max(0, x - textLeft - margin));
    else if (x > el.scrollLeft + el.clientWidth - margin)
      scroll.scrollLeftTo(x - el.clientWidth + margin);
  });

  /** Replaces the active side's selection with `text`. */
  const insert = (text: string, group?: string) => {
    if (readOnly) return;
    const side = active;
    const lines = linesOf(side);
    const before = selOf(side);
    const [from, to] = ordered(before);
    const { op, end } = replaceRange(lines, from, to, text);
    const after = caretAt(end);
    onEdit(side, op, { before, after, group });
    select(side, after, { reveal: true });
  };

  /** Deletes the selection, or the text between the caret and `target` when there is none. */
  const deleteTo = (target: (head: Pos, lines: readonly string[]) => Pos, group: string) => {
    if (readOnly) return;
    const side = active;
    const lines = linesOf(side);
    const before = selOf(side);
    if (!isCaret(before)) return insert("", group);
    const t = clampPos(lines, target(before.head, lines));
    if (t.line === before.head.line && t.col === before.head.col) return;
    const [from, to] = ordered({ anchor: before.head, head: t });
    const { op, end } = replaceRange(lines, from, to, "");
    const after = caretAt(end);
    onEdit(side, op, { before, after, group });
    select(side, after, { reveal: true });
  };

  const undoRedo = (which: "undo" | "redo" | Side) => {
    if (readOnly) return;
    const r =
      which === "undo"
        ? options.onUndo()
        : which === "redo"
          ? options.onRedo()
          : options.onUndoSide(which);
    const what =
      which === "redo"
        ? "Redo"
        : which === "undo"
          ? "Undo"
          : `Undo on the ${which === "a" ? "left" : "right"}`;
    if (!r) return log.debug("edit", `${what}: nothing to ${which === "redo" ? "redo" : "undo"}`);
    log.info("edit", what, { side: r.side === "a" ? "left" : "right", line: r.op.start + 1 });
    setActive(r.side);
    inputs[r.side].current?.focus({ preventScroll: true });
    // Show where the change happened. The remembered selection is right for typing, but for a
    // merge it is wherever the caret happened to be on that side (often line 1), so it is only
    // used when it lies within the changed lines. Revealing scrolls only if that spot is off-screen.
    const first = r.op.start;
    const last = r.op.start + Math.max(0, r.op.inserted.length - 1);
    const head = r.selection.head.line;
    select(r.side, head >= first && head <= last ? r.selection : caretAt({ line: first, col: 0 }), {
      reveal: true,
    });
  };

  // A new diff clears the landed outline and the counted position.
  useEffect(() => {
    void blocks;
    setLanded(null);
    setDiffBlock(null);
  }, [blocks]);
  const landedHere =
    landed &&
    blocks[landed.block] &&
    selOf(landed.side).head.line === landed.line &&
    isCaret(selOf(landed.side))
      ? landed
      : null;
  const landedRows = landedHere
    ? {
        first: rows.blockStart[landedHere.block],
        last:
          landedHere.block + 1 < blocks.length ? rows.blockStart[landedHere.block + 1] : rows.count,
        flash: landedHere.flash,
      }
    : null;
  const diffIndex =
    diffBlock !== null && blocks[diffBlock]
      ? blocks
          .slice(0, diffBlock + 1)
          .filter((b) => b.kind !== "equal" && b.kind !== "unimportant").length
      : 0;
  const changeCount = useMemo(
    () => blocks.filter((b) => b.kind !== "equal" && b.kind !== "unimportant").length,
    [blocks],
  );
  const { onLandedChange } = options;
  useEffect(
    () => onLandedChange?.(diffIndex ? { index: diffIndex, total: changeCount } : null),
    [diffIndex, changeCount, onLandedChange],
  );
  useEffect(() => () => onLandedChange?.(null), [onLandedChange]);

  /** Jumps to the next or previous change block relative to the caret on the active side. */
  const goToDifference = (direction: 1 | -1) => {
    const side = active;
    const index = side === "a" ? rows.a : rows.b;
    const caretLine = selOf(side).head.line;
    // Still where the last jump put the caret: measure from that block, not the caret's row
    // (on the side without lines in the block, the caret sits on the line after it, and
    // stepping back would find the same block again).
    const nav = lastJump.current;
    const caretRow =
      nav && nav.side === side && nav.line === caretLine && nav.row < rows.count
        ? nav.row
        : linesOf(side).length
          ? rowOfLine(side, caretLine)
          : 0;
    const isChange = (i: number) => blocks[i].kind !== "equal" && blocks[i].kind !== "unimportant";
    let target = -1;
    if (direction === 1) {
      for (let i = 0; i < blocks.length && target < 0; i++)
        if (isChange(i) && rows.blockStart[i] > caretRow) target = i;
    } else {
      for (let i = blocks.length - 1; i >= 0 && target < 0; i--) {
        const end = i + 1 < blocks.length ? rows.blockStart[i + 1] : rows.count;
        if (isChange(i) && end <= caretRow) target = i;
      }
    }
    if (target < 0)
      return log.debug("view", `No ${direction === 1 ? "next" : "previous"} difference`);
    log.info("view", direction === 1 ? "Next difference" : "Previous difference", {
      block: target,
    });
    const startRow = rows.blockStart[target];
    // Put the caret on the block's first line on this side, or where its lines would go.
    let r = startRow;
    while (r < rows.count && index[r] < 0) r++;
    const line = r < rows.count ? index[r] : Math.max(0, linesOf(side).length - 1);
    select(side, caretAt({ line, col: 0 }));
    lastJump.current = { side, line, row: startRow };
    setDiffBlock(target);
    setLanded((prev) => ({ block: target, side, line, flash: (prev?.flash ?? 0) + 1 }));
    const el = scroll.refs[side].current;
    if (el)
      scroll.scrollTo(scrollTopForRow(startRow, ROW_HEIGHT, el.clientHeight, rows.count, 1 / 3));
    scroll.scrollLeftTo(0);
  };

  return {
    inputs,
    active,
    setActive,
    focused,
    focusPane,
    blurPane,
    selOf,
    select,
    selectAll,
    rowOfLine,
    goalColumn,
    composing,
    insert,
    deleteTo,
    undoRedo,
    goToDifference,
    landedRows,
  };
}
