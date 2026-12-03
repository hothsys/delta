import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Side } from "../model/rowModel";
import type { GutterHandle } from "./Gutter";
import { BAND_ROWS, BAND_WIDTH, ROW_HEIGHT } from "./layout";
import type { OverviewHandle } from "./Overview";

/** Wheel steps at least this many pixels (a mouse wheel's clicks, not a trackpad) are eased. */
const SMOOTH_WHEEL_STEP = 40;

const other = (s: Side): Side => (s === "a" ? "b" : "a");

/** Everything DiffView needs to keep the two panes scrolling together. */
export interface ScrollSync {
  refs: Record<Side, RefObject<HTMLDivElement | null>>;
  rootRef: RefObject<HTMLDivElement | null>;
  gutterRef: RefObject<GutterHandle | null>;
  overviewRef: RefObject<OverviewHandle | null>;
  /** Which band of rows the viewport's top is in; changes far less often than the scroll offset. */
  band: number;
  /** The same for horizontal scrolling, in BAND_WIDTH steps; only long lines depend on it. */
  hBand: number;
  viewportHeight: number;
  /** Pane widths, so both panes can be given the same horizontal scroll range when the split is uneven. */
  paneWidths: { a: number; b: number };
  onScroll: (from: Side) => () => void;
  lead: (side: Side) => () => void;
  setLeader: (side: Side) => void;
  getScrollTop: () => number;
  getViewport: () => { scrollTop: number; height: number };
  scrollTo: (top: number) => void;
  scrollLeftTo: (left: number) => void;
}

/**
 * Keeps the two panes scrolling together: the pane the user last interacted with leads and the
 * other follows, with wheel handling, gutter/overview decoration sync and rendered band state.
 * Both panes render the same row model and the same content width, so their scroll ranges are
 * identical and syncing is a matter of copying scroll offsets.
 */
export function useScrollSync(restoreScroll: { current: number | null }): ScrollSync {
  const refA = useRef<HTMLDivElement>(null);
  const refB = useRef<HTMLDivElement>(null);
  /** One stable record for both pane refs, so effects and callbacks can depend on it. */
  const refs = useMemo(() => ({ a: refA, b: refB }), []);
  const rootRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<GutterHandle>(null);
  const overviewRef = useRef<OverviewHandle>(null);
  const [paneWidths, setPaneWidths] = useState({ a: 0, b: 0 });
  const [band, setBand] = useState(0);
  const [hBand, setHBand] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  useEffect(() => {
    const a = refs.a.current;
    const b = refs.b.current;
    if (!a || !b) return;
    const ro = new ResizeObserver(() => {
      setViewportHeight(b.clientHeight);
      setPaneWidths({ a: a.clientWidth, b: b.clientWidth });
    });
    ro.observe(a);
    ro.observe(b);
    return () => ro.disconnect();
  }, [refs]);

  // The pane the user last interacted with leads; the other follows. Programmatic scrolls and
  // layout clamps also fire scroll events, possibly in the same frame as the user's next scroll,
  // so letting either pane push its offsets would let a stale event drag the leader backwards.
  const leader = useRef<Side>("b");
  const lead = (side: Side) => () => {
    leader.current = side;
  };
  const setLeader = (side: Side) => {
    leader.current = side;
  };

  /** Brings the gutter, overview and rendered band up to date with the leading pane. */
  const syncDecorations = useCallback((leadEl: HTMLDivElement) => {
    // Cheap canvas updates every time, so nothing lags; React only re-renders on a new band.
    gutterRef.current?.draw(leadEl.scrollTop);
    overviewRef.current?.setViewport(leadEl.scrollTop, leadEl.clientHeight);
    setBand(Math.floor(leadEl.scrollTop / (BAND_ROWS * ROW_HEIGHT)));
    setHBand(Math.floor(leadEl.scrollLeft / BAND_WIDTH));
  }, []);

  // Scrollbar drags, keyboard scrolling and caret moves scroll one pane; the other follows here.
  // A scroll the app didn't make (a scrollbar drag, keyboard scrolling) on the follower makes
  // it the leader: WebKit reports no pointer press on scrollbars, so the drag would otherwise
  // be pulled back. Any such scroll also stops a running wheel animation, which would undo it.
  const onScroll = (from: Side) => () => {
    const el = refs[from].current;
    if (!el) return;
    const exp = expected.current[from];
    expected.current[from] = null;
    const programmatic =
      exp !== null &&
      Math.abs(el.scrollTop - exp.top) <= 1 &&
      Math.abs(el.scrollLeft - exp.left) <= 1;
    if (!programmatic) {
      leader.current = from;
      const w = wheel.current;
      if (w.frame) {
        cancelAnimationFrame(w.frame);
        w.frame = 0;
      }
    }
    const leadEl = refs[leader.current].current;
    const followEl = refs[other(leader.current)].current;
    if (!leadEl || !followEl) return;
    if (followEl.scrollTop !== leadEl.scrollTop || followEl.scrollLeft !== leadEl.scrollLeft) {
      setScroll(followEl, leadEl.scrollTop, leadEl.scrollLeft);
    }
    if (from === leader.current) syncDecorations(leadEl);
  };

  /**
   * Wheel and trackpad scrolling over the panes, gutter or overview moves both panes in the same
   * frame. Left to the browser, only the pane under the pointer would scroll natively, and the
   * other would catch up only when a scroll event reached script, which browsers (Safari
   * especially) deliver less often than they paint, so it visibly lagged and jumped.
   * The offsets are kept unrounded here, so small trackpad deltas aren't lost to rounding.
   * Trackpads send small steps every frame and are applied at once; a mouse wheel's large
   * steps are eased over a few frames, as the browser would, so they don't jump.
   */
  const wheel = useRef({ top: 0, left: 0, targetTop: 0, targetLeft: 0, frame: 0 });
  /** Offsets the app last set on each pane, so its own scrolls can be told from the user's. */
  const expected = useRef<Record<Side, { top: number; left: number } | null>>({ a: null, b: null });
  const setScroll = useCallback(
    (el: HTMLDivElement, top: number, left: number) => {
      const side: Side = el === refs.a.current ? "a" : "b";
      el.scrollTop = top;
      el.scrollLeft = left;
      expected.current[side] = { top: el.scrollTop, left: el.scrollLeft };
    },
    [refs],
  );
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const apply = () => {
      const w = wheel.current;
      for (const ref of [refs.a, refs.b]) if (ref.current) setScroll(ref.current, w.top, w.left);
      const leadEl = refs[leader.current].current;
      if (leadEl) syncDecorations(leadEl);
    };
    const step = () => {
      const w = wheel.current;
      const t = w.targetTop - w.top;
      const l = w.targetLeft - w.left;
      const done = Math.abs(t) < 0.5 && Math.abs(l) < 0.5;
      w.top = done ? w.targetTop : w.top + t * 0.35;
      w.left = done ? w.targetLeft : w.left + l * 0.35;
      apply();
      w.frame = done ? 0 : requestAnimationFrame(step);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !(e.target as Element).closest(".pane, .gutter, .overview")) return; // Ctrl: zoom.
      const leadEl = refs[leader.current].current;
      if (!leadEl) return;
      e.preventDefault();
      // Wheel deltas can be in pixels, lines or pages; Shift turns a plain wheel sideways.
      const unit = e.deltaMode === 1 ? ROW_HEIGHT : e.deltaMode === 2 ? leadEl.clientHeight : 1;
      let dx = e.deltaX * unit;
      let dy = e.deltaY * unit;
      if (e.shiftKey && dx === 0) [dx, dy] = [dy, 0];
      const w = wheel.current;
      if (!w.frame) {
        // Resync after anything else scrolled (scrollbar, keyboard, jumps).
        if (Math.abs(w.top - leadEl.scrollTop) >= 1) w.top = leadEl.scrollTop;
        if (Math.abs(w.left - leadEl.scrollLeft) >= 1) w.left = leadEl.scrollLeft;
        w.targetTop = w.top;
        w.targetLeft = w.left;
      }
      w.targetTop = Math.max(
        0,
        Math.min(leadEl.scrollHeight - leadEl.clientHeight, w.targetTop + dy),
      );
      w.targetLeft = Math.max(
        0,
        Math.min(leadEl.scrollWidth - leadEl.clientWidth, w.targetLeft + dx),
      );
      if (w.frame || Math.abs(dx) >= SMOOTH_WHEEL_STEP || Math.abs(dy) >= SMOOTH_WHEEL_STEP) {
        if (!w.frame) w.frame = requestAnimationFrame(step);
      } else {
        w.top = w.targetTop;
        w.left = w.targetLeft;
        apply();
      }
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
      cancelAnimationFrame(wheel.current.frame);
    };
  }, [refs, setScroll, syncDecorations]);

  const getScrollTop = useCallback(() => refs[leader.current].current?.scrollTop ?? 0, [refs]);
  const getViewport = useCallback(
    () => ({ scrollTop: getScrollTop(), height: refs.b.current?.clientHeight ?? 0 }),
    [getScrollTop, refs],
  );
  // Programmatic scrolls move both panes at once, so there is nothing for the follower to catch up on.
  const scrollTo = useCallback(
    (top: number) => {
      for (const ref of [refs.a, refs.b])
        if (ref.current) setScroll(ref.current, top, ref.current.scrollLeft);
    },
    [refs, setScroll],
  );
  const scrollLeftTo = useCallback(
    (left: number) => {
      for (const ref of [refs.a, refs.b])
        if (ref.current) setScroll(ref.current, ref.current.scrollTop, left);
    },
    [refs, setScroll],
  );

  // A scroll offset to apply once on mount (after a reload), then cleared.
  useLayoutEffect(() => {
    const top = restoreScroll.current;
    restoreScroll.current = null;
    if (top) scrollTo(top);
  }, [restoreScroll, scrollTo]);

  return {
    refs,
    rootRef,
    gutterRef,
    overviewRef,
    band,
    hBand,
    viewportHeight,
    paneWidths,
    onScroll,
    lead,
    setLeader,
    getScrollTop,
    getViewport,
    scrollTo,
    scrollLeftTo,
  };
}
