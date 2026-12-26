import type { KeyboardEvent, MouseEvent, Ref } from "react";
import type { DiffStats, WhitespaceMode } from "../../../engine";
import { CompareOptions } from "./CompareOptions";
import { HomeButton } from "./HomeButton";
import { ArrowDownIcon, ArrowUpIcon, RefreshIcon } from "./icons";
import { ThemeButton } from "./ThemeButton";

export type Theme = "light" | "dark";

interface ToolbarProps {
  whitespace: WhitespaceMode;
  onWhitespaceChange: (mode: WhitespaceMode) => void;
  ignoreCase: boolean;
  onIgnoreCaseChange: (value: boolean) => void;
  ignoreComments: boolean;
  onIgnoreCommentsChange: (value: boolean) => void;
  /** False when neither compared file has a known comment syntax. */
  commentsAvailable: boolean;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  stats: DiffStats | null;
  /** When the text is identical but the files still differ (encoding, line endings…), says how. */
  identicalNote?: string | null;
  /** Moves to the previous (-1) or next (1) difference. */
  onDifference: (direction: 1 | -1) => void;
  /** The current difference position, kept across pane clicks: shown as "2 of 5". */
  position?: { index: number; total: number } | null;
  busy: boolean;
  elapsedMs: number;
  canRefresh: boolean;
  onRefresh: () => void;
  /** Present when this comparison was opened from a folder comparison. */
  onBackToFolders?: () => void;
  /** Back to the start screen (the comparison stays open and can be resumed). */
  onHome: () => void;
  /** Find in the open diff: the field, the match count, and navigation. */
  find: {
    inputRef: Ref<HTMLInputElement>;
    query: string;
    onQueryChange: (query: string) => void;
    /** The match the caret is on, as "2 of 5" (null when there is no match or no query). */
    position?: { index: number; total: number } | null;
    /** Moves to the next (1) or previous (-1) match, wrapping around. */
    onFind: (direction: 1 | -1) => void;
    /** True while the field is disabled (Prettify is on, or no comparison is open). */
    disabled: boolean;
    disabledReason?: string;
  };
  prettify: {
    on: boolean;
    /** Why it can't be used for these files, if it can't. */
    unavailable?: string;
    onToggle: () => void;
  };
}

export function Toolbar(props: ToolbarProps) {
  const { stats } = props;
  const noDifferences = !stats || stats.changeBlocks === 0;
  // Pressing an arrow keeps the editor's focus and caret, so F7 and typing carry on from there.
  const keepFocus = (e: MouseEvent) => e.preventDefault();
  const differenceCount = !stats
    ? ""
    : stats.changeBlocks === 0
      ? (props.identicalNote ?? "Identical")
      : props.position
        ? `${props.position.index} of ${stats.changeBlocks}`
        : `${stats.changeBlocks}`;
  // Reserve room for the widest count this comparison can show ("38 of 38"),
  // so stepping through differences does not push the Find group sideways.
  const differenceCountMinWidth =
    stats && stats.changeBlocks > 0
      ? `${`${stats.changeBlocks} of ${stats.changeBlocks}`.length}ch`
      : undefined;

  return (
    <div className="toolbar comparison-toolbar">
      <div className="toolbar-controls">
        <div className="toolbar-primary">
          <HomeButton onClick={props.onHome} />
          {props.onBackToFolders && (
            <button
              type="button"
              onClick={props.onBackToFolders}
              title="Back to the folder comparison"
            >
              ← Folders
            </button>
          )}
          <span className="toolbar-sep" />
          <CompareOptions
            whitespace={props.whitespace}
            onWhitespaceChange={props.onWhitespaceChange}
            ignoreCase={props.ignoreCase}
            onIgnoreCaseChange={props.onIgnoreCaseChange}
            ignoreComments={props.ignoreComments}
            onIgnoreCommentsChange={props.onIgnoreCommentsChange}
            commentsAvailable={props.commentsAvailable}
          />
          <button
            type="button"
            className={`prettify-button${props.prettify.on ? " on" : ""}`}
            aria-pressed={props.prettify.on}
            onClick={props.prettify.onToggle}
            disabled={!!props.prettify.unavailable}
            title={
              props.prettify.unavailable ??
              (props.prettify.on
                ? "Turn off Prettify and edit the files again"
                : "Format both files one statement, rule or element per line, for a readable comparison (read-only)")
            }
          >
            {"{ }"} Prettify
          </button>
        </div>

        <div className="toolbar-nav">
          <fieldset className="toolbar-group diff-nav" aria-label="Differences">
            <span className="toolbar-group-label">Differences</span>
            <strong
              className="diff-count"
              aria-live="polite"
              style={{ minWidth: differenceCountMinWidth }}
            >
              {differenceCount}
            </strong>
            <button
              type="button"
              className="icon-button"
              onMouseDown={keepFocus}
              onClick={() => props.onDifference(-1)}
              disabled={noDifferences}
              title="Previous difference (Shift+F7)"
              aria-label="Previous difference"
            >
              <ArrowUpIcon />
            </button>
            <button
              type="button"
              className="icon-button"
              onMouseDown={keepFocus}
              onClick={() => props.onDifference(1)}
              disabled={noDifferences}
              title="Next difference (F7)"
              aria-label="Next difference"
            >
              <ArrowDownIcon />
            </button>
          </fieldset>

          <fieldset className="toolbar-group find-nav" aria-label="Find">
            <input
              type="text"
              className="find-input"
              ref={props.find.inputRef}
              value={props.find.query}
              onChange={(e) => props.find.onQueryChange(e.target.value)}
              onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                props.find.onFind(e.shiftKey ? -1 : 1);
              }}
              disabled={props.find.disabled}
              placeholder="Find"
              aria-label="Find in diff"
              title={
                props.find.disabledReason ??
                "Find in the open diff (Enter for the next match, Shift+Enter for the previous)"
              }
            />
            <span className="find-count" aria-live="polite">
              {props.find.position
                ? `Match ${props.find.position.index} of ${props.find.position.total}`
                : props.find.query
                  ? "No matches"
                  : ""}
            </span>
            <button
              type="button"
              className="icon-button"
              onMouseDown={keepFocus}
              onClick={() => props.find.onFind(-1)}
              disabled={props.find.disabled || !props.find.position}
              title="Previous match (Shift+Enter)"
              aria-label="Previous match"
            >
              <ArrowUpIcon />
            </button>
            <button
              type="button"
              className="icon-button"
              onMouseDown={keepFocus}
              onClick={() => props.find.onFind(1)}
              disabled={props.find.disabled || !props.find.position}
              title="Next match (Enter)"
              aria-label="Next match"
            >
              <ArrowDownIcon />
            </button>
          </fieldset>
        </div>

        <div className="toolbar-utilities">
          <button
            type="button"
            className="icon-button"
            onClick={props.onRefresh}
            disabled={!props.canRefresh}
            title="Refresh: reload both files from disk (F5)"
            aria-label="Refresh"
          >
            <RefreshIcon />
          </button>

          <ThemeButton
            theme={props.theme}
            onToggle={() => props.onThemeChange(props.theme === "dark" ? "light" : "dark")}
          />
        </div>
      </div>

      {(stats || props.busy) && (
        <div className="stats">
          {stats && (
            <>
              <span className="stat mod">{stats.modifiedPairs} modified</span>
              <span className="stat ins">{stats.insertedLines} inserted</span>
              <span className="stat del">{stats.deletedLines} deleted</span>
              <span className="stat minor">{stats.unimportantLines} unimportant</span>
              {!props.busy && <span className="elapsed">{Math.round(props.elapsedMs)} ms</span>}
            </>
          )}
          {props.busy && <span className="elapsed">Comparing…</span>}
        </div>
      )}
    </div>
  );
}
