import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { commentSyntaxForExtension, joinLines, type WhitespaceMode } from "../../engine";
import type {
  Command,
  ComparisonKind,
  LoadedFile,
  LogInfo,
  ReadResult,
  RecentComparison,
  RecentList,
} from "../../shared/api";
import { BUILD } from "../../shared/buildInfo";
import { commandForKey, isShortcutOnly } from "../../shared/menu";
import { AboutDialog } from "./components/AboutDialog";
import { ContextMenu } from "./components/ContextMenu";
import { DiffView, type DiffViewHandle } from "./components/DiffView";
import { FolderView } from "./components/FolderView";
import { LONG_LINE } from "./components/layout";
import { MenuBar } from "./components/MenuBar";
import { Notice, type NoticeState } from "./components/Notice";
import { PrettifyBar } from "./components/PrettifyBar";
import { StartScreen } from "./components/StartScreen";
import { Toolbar } from "./components/Toolbar";
import { log, setLogLevel } from "./log";
import {
  conventionsDiffer,
  type FileDetails,
  identicalNote,
  isAsciiText,
  savedEolCounts,
} from "./model/fileDetails";
import type { Side } from "./model/rowModel";
import { endsWithNewline, fileLineCount } from "./model/textEdit";
import { api } from "./platform";
import { prettifyAvailability } from "./prettify/kinds";
import { fromFile, newSourceId, type Source, sideName, useComparison } from "./useComparison";
import { type Mode, useFolderComparison } from "./useFolderComparison";
import { usePrettify } from "./usePrettify";
import { useTheme } from "./useTheme";

const isMac = navigator.platform.toUpperCase().includes("MAC");

const emptySource = (side: Side): Source => ({
  id: newSourceId(),
  label: side === "a" ? "Left" : "Right",
  text: "",
});

/** File extension without the dot, lowercased, or `undefined` when the path has none. */
const extensionOf = (path: string | undefined): string | undefined => {
  if (!path) return undefined;
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return name.slice(dot + 1).toLowerCase();
};

/**
 * The extension whose comment syntax a comparison uses: the left file's when
 * the engine knows its syntax, else the right file's. Undefined when neither
 * side resolves to a known comment syntax.
 */
const resolveCommentExtension = (
  leftPath: string | undefined,
  rightPath: string | undefined,
): string | undefined => {
  const left = extensionOf(leftPath);
  if (left && commentSyntaxForExtension(left)) return left;
  const right = extensionOf(rightPath);
  if (right && commentSyntaxForExtension(right)) return right;
  return undefined;
};

/** How often the start screen re-checks whether recent paths (and their drives) are available. */
const RECENTS_REFRESH_MS = 3000;

export function App() {
  const [mode, setMode] = useState<Mode>("start");
  const [sources, setSources] = useState<Record<Side, Source>>(() => ({
    a: emptySource("a"),
    b: emptySource("b"),
  }));
  const [whitespace, setWhitespace] = useState<WhitespaceMode>("exact");
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [ignoreComments, setIgnoreComments] = useState(false);
  const { theme, changeTheme, toggleTheme } = useTheme();
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const view = useRef<DiffViewHandle>(null);
  /** The comparison left open when going Home, so the start screen can offer to resume it. */
  const [resumeMode, setResumeMode] = useState<"files" | "folders" | null>(null);
  const [recents, setRecents] = useState<RecentList>({ items: [], homeDir: "" });
  const [logInfo, setLogInfo] = useState<LogInfo | null>(null);
  /** The difference F7 or the toolbar arrows moved to ("2 of 5"), while the caret is still there. */
  const [diffPosition, setDiffPosition] = useState<{ index: number; total: number } | null>(null);
  /** The find query in the toolbar, and the match the caret is on ("2 of 5"). */
  const [findQuery, setFindQuery] = useState("");
  const findInput = useRef<HTMLInputElement>(null);
  const [findPosition, setFindPosition] = useState<{ index: number; total: number } | null>(null);

  /**
   * The extension whose comment syntax the comparison uses: the left file's
   * when it has one, else the right file's. Undefined when neither side has a
   * known comment syntax, which greys out the Ignore comments checkbox.
   */
  const commentExtension = useMemo(
    () =>
      resolveCommentExtension(
        sources.a.file?.path ?? sources.a.missingPath,
        sources.b.file?.path ?? sources.b.missingPath,
      ),
    [sources.a.file?.path, sources.a.missingPath, sources.b.file?.path, sources.b.missingPath],
  );

  const options = useMemo(
    () => ({ whitespace, ignoreCase, ignoreComments, extension: commentExtension }),
    [whitespace, ignoreCase, ignoreComments, commentExtension],
  );

  // Prettify: both sides formatted for a read-only comparison. The documents shown are swapped
  // for formatted ones; the originals stay as they are, so turning it off returns to them.
  const [prettyOn, setPrettyOn] = useState(false);
  const availability = useMemo(
    () =>
      prettifyAvailability(
        { path: sources.a.file?.path ?? sources.a.missingPath, text: sources.a.text },
        { path: sources.b.file?.path ?? sources.b.missingPath, text: sources.b.text },
      ),
    [
      sources.a.file?.path,
      sources.a.missingPath,
      sources.a.text,
      sources.b.file?.path,
      sources.b.missingPath,
      sources.b.text,
    ],
  );
  const pretty = usePrettify(prettyOn, sources, availability.ok ? availability.kinds : null);
  const shown =
    prettyOn && pretty.state.status === "ready" && pretty.state.sources
      ? pretty.state.sources
      : sources;
  const READ_ONLY = "Prettified view: read-only. Turn off Prettify to edit, merge or save.";

  const cmp = useComparison(shown.a, shown.b, options);
  const edited = cmp.isEdited;

  // Let the main process warn before the window closes with unsaved edits.
  const anyEdited = edited("a") || edited("b");
  useEffect(() => api.setUnsavedChanges(anyEdited), [anyEdited]);

  const confirmDiscard = async (sides: Side[]) => {
    const dirty = sides.filter(edited);
    if (dirty.length === 0) return true;
    const ok = await api.confirm({
      message: `Discard your changes to ${dirty.map((s) => sources[s].label).join(" and ")}?`,
      detail: "Your edits have not been saved.",
      confirmLabel: "Discard Changes",
    });
    log.info("edit", ok ? "Discarded unsaved changes" : "Kept unsaved changes", {
      sides: dirty.map(sideName).join(","),
    });
    return ok;
  };

  /**
   * Before the file comparison is left for something else: asks about unsaved edits and, if
   * the user agrees, discards them by re-reading those sides from disk. False if cancelled.
   */
  const leaveFiles = async (): Promise<boolean> => {
    const dirty = (["a", "b"] as const).filter(edited);
    if (dirty.length === 0) return true;
    if (!(await confirmDiscard([...dirty]))) return false;
    const fresh = await Promise.all(
      dirty.map(async (s) => {
        const f = sources[s].file;
        const r = f && (await api.readFile(f.path));
        return r?.ok ? fromFile(r.file) : { ...sources[s], id: newSourceId() };
      }),
    );
    setSources((cur) => {
      const next = { ...cur };
      dirty.forEach((s, i) => {
        next[s] = fresh[i];
      });
      return next;
    });
    return true;
  };

  /** Shows an error notice for a failed read; returns the file when it worked. */
  const fileOrNotice = (r: ReadResult): LoadedFile | null => {
    if (r.ok) return r.file;
    setNotice({ kind: "error", text: r.message });
    return null;
  };

  const remember = (kind: ComparisonKind, left: string, right: string) =>
    void api.rememberComparison(kind, left, right);

  // The folder comparison: both trees, copying across, watching and polling for outside changes.
  // showFiles is defined after the hook (it closes the folders), so the hook gets it by ref.
  const showFilesRef = useRef<(a: Source, b: Source, fromFolders?: boolean) => Promise<void>>(
    async () => {},
  );
  const folders = useFolderComparison({
    mode,
    setMode,
    setResumeMode,
    setPrettyOn,
    setNotice,
    leaveFiles,
    showFilesRef,
    remember,
    fileOrNotice,
  });

  const title =
    mode === "files"
      ? `${sources.a.label} ↔ ${sources.b.label} · Delta`
      : mode === "folders" && folders.roots
        ? `${baseName(folders.roots.left)} ↔ ${baseName(folders.roots.right)} · Delta`
        : "Delta";
  useEffect(() => {
    document.title = title;
  }, [title]);

  /** Shows two files side by side. `fromFolders` keeps the way back to the folder comparison. */
  const showFiles = async (a: Source, b: Source, fromFolders = false) => {
    if (!(await confirmDiscard(["a", "b"]))) return;
    if (!fromFolders) {
      folders.closeFolders();
      // Files opened from inside a folder comparison are not listed separately.
      if (a.file && b.file) remember("files", a.file.path, b.file.path);
    }
    setPrettyOn(false);
    log.info("files", "Comparing files", {
      left: a.file?.path ?? a.missingPath,
      right: b.file?.path ?? b.missingPath,
      fromFolders: fromFolders || undefined,
    });
    setResumeMode(null);
    setNotice(null);
    setSources({ a, b });
    setMode("files");
  };
  showFilesRef.current = showFiles;

  /** Asks for a left and then a right file. Cancelling either leaves things as they were. */
  const compareFiles = async (preset?: LoadedFile) => {
    const leftResult = preset ? null : await api.openFileDialog("Choose the left file");
    const left = preset ?? (leftResult && fileOrNotice(leftResult));
    if (!left) return log.debug("files", "No left file chosen");
    const rightResult = await api.openFileDialog("Choose the right file");
    const right = rightResult && fileOrNotice(rightResult);
    if (!right) return log.debug("files", "No right file chosen");
    await showFiles(fromFile(left), fromFile(right));
  };

  /** Scroll offset to restore once the reloaded comparison is on screen. */
  const restoreScroll = useRef<number | null>(null);

  /**
   * Re-reads sides from disk, asking first about any with unsaved edits. `ask: false` is for
   * a Reload the user just chose, and `includeMissing` lets a side that was missing pick up
   * a file that has appeared where it would have been created. Either way the side is rebuilt
   * from the file, so its saved version is refreshed and the next save does not prompt again.
   */
  const reload = async (
    sides: Side[] = ["a", "b"],
    opts: { ask?: boolean; includeMissing?: boolean } = {},
  ) => {
    const targets = sides.flatMap((side) => {
      const path =
        sources[side].file?.path ?? (opts.includeMissing ? sources[side].missingPath : undefined);
      return path ? [{ side, path }] : [];
    });
    if (
      targets.length === 0 ||
      (opts.ask !== false && !(await confirmDiscard(targets.map((t) => t.side))))
    )
      return;
    const results = await Promise.all(targets.map((t) => api.readFile(t.path)));
    const errors = results.flatMap((r) => (r.ok ? [] : [r.message]));
    log.info("files", "Reloaded from disk", {
      sides: targets.map((t) => sideName(t.side)).join(","),
      failed: errors.length || undefined,
    });
    setNotice(errors.length ? { kind: "error", text: errors.join(" ") } : null);
    restoreScroll.current = view.current?.scrollTop() ?? 0;
    setSources((s) => {
      const next = { ...s };
      targets.forEach(({ side }, i) => {
        const r = results[i];
        if (r.ok) next[side] = fromFile(r.file);
      });
      return next;
    });
  };

  /** Saves one side to its file (creating it for a side that was missing), or asks where with `as`. */
  const save = async (side: Side, as = false) => {
    if (mode !== "files" || prettyOn) return;
    const source = sources[side];
    const doc = cmp.docs[side];
    let path = source.file?.path ?? source.missingPath;
    const chosen = as || !path;
    if (chosen) {
      path = (await api.saveFileDialog(path ?? source.label)) ?? undefined;
      if (!path) return log.debug("files", "Save cancelled", { side: sideName(side) });
    }
    if (!path) return;
    const targetPath = path;
    // A normal save carries the version the side was opened or last saved at (null for a
    // missing side), checked where the file is written. Save As writes to a chosen path
    // and sends no version, so it is unaffected.
    const expected = chosen ? undefined : source.file ? source.file.version : null;
    // A file being created (missing from one folder) follows its counterpart's conventions.
    const other = side === "a" ? "b" : "a";
    const model = source.file ?? sources[other].file;
    const eol = model?.eol ?? "\n";
    const encoding = model?.encoding ?? "utf8";
    const attempt = async (overwriteConfirmed = false) => {
      // The document holds a final line break as an empty last line, so joining its lines gives the text exactly.
      const trailingNewline = endsWithNewline(doc.lines);
      const version = doc.version;
      const text = joinLines(doc.lines, eol, false);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional - matches characters outside the Latin-1 range to gate the save-as-UTF-8 prompt
      if (encoding === "latin1" && /[^\u0000-\u00ff]/.test(text)) {
        const ok = await api.confirm({
          message: `Save ${source.label} as UTF-8?`,
          detail:
            "It was read as Latin-1, which can't store some of the characters it now contains. Saving converts the whole file to UTF-8.",
          confirmLabel: "Save as UTF-8",
        });
        log.info("files", ok ? "Saving as UTF-8 (was Latin-1)" : "Save cancelled: kept Latin-1", {
          side: sideName(side),
        });
        if (!ok) return;
      }
      const result = await api.saveFile({
        path: targetPath,
        text,
        encoding,
        expected,
        // Overwrite is a separate request, sent only after the user chooses it below.
        ...(overwriteConfirmed ? { overwriteConfirmed: true as const } : {}),
      });
      log.info(
        "files",
        result.ok
          ? `Saved the ${sideName(side)} side`
          : result.conflict
            ? `Save conflict on the ${sideName(side)} side`
            : `Could not save the ${sideName(side)} side`,
        {
          path: targetPath,
          as: as || undefined,
          lines: doc.lines.length,
          error: result.ok ? undefined : result.message,
        },
      );
      if (!result.ok) {
        if (result.conflict) {
          setNotice({
            kind: "error",
            saveConflictPath: result.path,
            text: `${result.name} changed on disk since it was opened or last saved. Overwrite it with your edits, or reload it and discard them?`,
            actions: [
              { label: "Overwrite", run: () => void attempt(true) },
              {
                label: "Reload",
                run: () => void reload([side], { ask: false, includeMissing: true }),
              },
            ],
          });
        } else {
          setNotice({ kind: "error", text: `Could not save ${source.label}: ${result.message}` });
        }
        return;
      }
      if (overwriteConfirmed) setNotice(null);
      // Only mark clean if nothing was typed while the write was in flight.
      if (doc.version === version) cmp.markSaved(side);
      if (folders.roots) folders.markStale();
      setSources((s) => ({
        ...s,
        [side]: {
          ...s[side],
          label: result.name,
          // What's on disk now: turning Prettify on (or off) builds from this.
          text,
          saved: (s[side].saved ?? 0) + 1,
          missingPath: undefined,
          file: {
            path: result.path,
            encoding: result.encoding,
            eol,
            mtimeMs: result.mtimeMs,
            size: result.size,
            version: result.version,
            // Saving writes every line with one ending, which settles mixed endings.
            eolCounts: savedEolCounts(fileLineCount(doc.lines), eol, trailingNewline),
            asciiOnly: result.encoding === "utf8" && isAsciiText(text),
          },
        },
      }));
    };
    await attempt();
  };

  // Tell the main process which files to watch, and offer a reload when one changes elsewhere.
  // Memoized so the watch effect below only re-runs when the watched set changes.
  const watched = useMemo(
    () =>
      mode === "files"
        ? [sources.a.file?.path, sources.b.file?.path].filter((p): p is string => !!p)
        : [],
    [mode, sources.a.file?.path, sources.b.file?.path],
  );
  useEffect(() => void api.watchFiles(watched), [watched]);
  const onFileChanged = useRef<(path: string) => void>(() => {});
  onFileChanged.current = (path: string) => {
    const sides = (["a", "b"] as const).filter((s) => sources[s].file?.path === path);
    if (sides.length === 0) return;
    // The save-conflict prompt already offers Overwrite and Reload for this change.
    if (notice?.saveConflictPath === path) return;
    const names = sides.map((s) => sources[s].label).join(" and ");
    const unsavedNote = sides.some(edited) ? " Reloading will discard your unsaved edits." : "";
    log.info("files", "Changed on disk; offered to reload", {
      path,
      unsaved: sides.some(edited) || undefined,
    });
    setNotice({
      kind: "info",
      text: `${names} changed on disk.${unsavedNote}`,
      actions: [{ label: "Reload", run: () => void reload(sides) }],
    });
  };
  useEffect(() => api.onFileChanged((p) => onFileChanged.current(p)), []);

  // ---- Home and recent comparisons -------------------------------------------------------

  const goHome = () => {
    log.info("app", "Home", { from: mode });
    setResumeMode(mode === "start" ? resumeMode : mode);
    setNotice(null);
    setMode("start");
  };

  /** Back to a folder comparison left open from Home; refreshes it if a file was saved since. */
  const resumeFolders = () => {
    log.info("app", "Resumed the folder comparison");
    setResumeMode(null);
    setMode("folders");
    folders.rescanIfStale();
  };

  /** Back to a file comparison left open from Home; says so if a file changed on disk meanwhile. */
  const resumeFiles = async () => {
    log.info("app", "Resumed the file comparison");
    setResumeMode(null);
    setMode("files");
    for (const side of ["a", "b"] as const) {
      const f = sources[side].file;
      if (!f) continue;
      const r = await api.readFile(f.path);
      if (r.ok && r.file.mtimeMs !== f.mtimeMs) onFileChanged.current(f.path);
    }
  };

  const loadRecents = useCallback(async () => setRecents(await api.recentComparisons()), []);

  // On the start screen, keep the list and each path's availability current: drives can be
  // plugged in or ejected while it is showing.
  useEffect(() => {
    if (mode !== "start") return;
    void loadRecents();
    const timer = window.setInterval(
      () => !document.hidden && void loadRecents(),
      RECENTS_REFRESH_MS,
    );
    const onFocus = () => void loadRecents();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [mode, loadRecents]);

  const openRecent = async (item: RecentComparison) => {
    log.info("app", "Opened a recent comparison", { kind: item.kind });
    if (item.kind === "folders")
      void folders.showFolders({ left: item.left.path, right: item.right.path });
    else await openPaths([item.left.path, item.right.path]);
  };

  const forgetRecent = async (item: RecentComparison) => {
    log.info("app", "Removed a recent comparison", {
      kind: item.kind,
      left: item.left.path,
      right: item.right.path,
    });
    await api.forgetComparison(item.kind, item.left.path, item.right.path);
    await loadRecents();
  };

  // ---- Paths from the command line -------------------------------------------------------

  /** Two files compare as files, two folders as folders. One file starts a file comparison. */
  const openPaths = async (paths: string[]) => {
    const kinds = await Promise.all(paths.slice(0, 2).map((p) => api.pathKind(p)));
    if (paths.length >= 2 && kinds[0] === "dir" && kinds[1] === "dir")
      return void folders.showFolders({ left: paths[0], right: paths[1] });
    if (paths.length >= 2 && kinds[0] === "file" && kinds[1] === "file") {
      const [l, r] = await Promise.all([api.readFile(paths[0]), api.readFile(paths[1])]);
      const left = fileOrNotice(l);
      const right = fileOrNotice(r);
      if (left && right) await showFiles(fromFile(left), fromFile(right));
      return;
    }
    if (paths.length === 1 && kinds[0] === "file") {
      const left = fileOrNotice(await api.readFile(paths[0]));
      if (left) await compareFiles(left);
      return;
    }
    const missing = paths.slice(0, 2).filter((_, i) => kinds[i] === null);
    log.warn("app", "Nothing to compare at the paths given", {
      paths: paths.join(" | "),
      missing: missing.length,
    });
    setNotice({
      kind: "error",
      text: missing.length
        ? `${missing.join(" and ")} ${missing.length > 1 ? "weren't" : "wasn't"} found.`
        : "Choose two files or two folders to compare.",
    });
  };

  const [aboutOpen, setAboutOpen] = useState(false);

  // ---- Menu commands ---------------------------------------------------------------------

  // Commands arrive through one subscription; the ref always holds this render's handler.
  const onCommand = useRef<(c: Command) => void>(() => {});
  onCommand.current = (command: Command) => {
    // The native menu doesn't grey items out, so commands that don't apply here do nothing.
    if (!commandEnabled(command))
      return log.debug("menu", "Command not available here", { command, mode });
    log.debug("menu", "Command", { command });
    switch (command) {
      case "compare-files":
        return void compareFiles();
      case "compare-folders":
        return void folders.compareFolders();
      case "save":
        return void save(view.current?.activeSide() ?? "a");
      case "save-as":
        return void save(view.current?.activeSide() ?? "a", true);
      case "save-left":
        return void save("a");
      case "save-right":
        return void save("b");
      case "refresh":
        return void (mode === "folders" ? folders.rescan() : reload());
      case "undo":
        return view.current?.undo();
      case "redo":
        return view.current?.redo();
      case "select-all":
        return view.current?.selectAll();
      case "find": {
        if (document.querySelector(".modal-backdrop, dialog[open]")) return;
        findInput.current?.focus();
        findInput.current?.select();
        return;
      }
      case "next-difference":
        return view.current?.goToDifference(1);
      case "previous-difference":
        return view.current?.goToDifference(-1);
      case "toggle-theme":
        return toggleTheme();
      case "toggle-prettify":
        return void setPrettify(!prettyOn);
      case "toggle-debug-logging":
        return void toggleDebugLogging();
      case "open-logs-folder":
        return void api.openLogsFolder().catch((err: unknown) => {
          log.warn("app", "Could not open the logs folder", {}, err);
          setNotice({
            kind: "error",
            text: `Could not open the logs folder: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
      case "copy-diagnostics":
        return void copyDiagnostics();
      case "about":
        return setAboutOpen(true);
    }
  };
  useEffect(() => api.onCommand((c) => onCommand.current(c)), []);

  // ---- Prettify --------------------------------------------------------------------------

  /** Turns Prettify on or off. On asks about unsaved edits first: it formats the files as on disk. */
  const setPrettify = async (on: boolean) => {
    if (on === prettyOn) return;
    if (on) {
      if (!availability.ok) return;
      if (!(await leaveFiles())) return;
      log.info("prettify", "Prettify on", {
        left: availability.kinds.a,
        right: availability.kinds.b,
      });
      setNotice((n) => (n?.text === MINIFIED_HINT ? null : n));
    } else log.info("prettify", "Prettify off");
    setPrettyOn(on);
  };
  /** This render's `setPrettify`, for the notice action below (the plain function is re-created each render). */
  const setPrettifyRef = useRef(setPrettify);
  setPrettifyRef.current = setPrettify;
  const cancelPrettify = () => {
    pretty.cancel();
    setPrettyOn(false);
  };

  // The native menu's check mark follows the toggle.
  useEffect(
    () => api.setMenuChecked("toggle-prettify", prettyOn && mode === "files"),
    [prettyOn, mode],
  );

  // A side that couldn't be formatted is shown as it is, with the reason.
  useEffect(() => {
    const { status, errors } = pretty.state;
    if (status !== "ready" || (!errors.a && !errors.b)) return;
    const parts = (["a", "b"] as const).flatMap((s) =>
      errors[s]
        ? [`The ${sideName(s)} file couldn't be prettified (${errors[s]}), so it's shown as it is.`]
        : [],
    );
    setNotice({ kind: "error", text: parts.join(" ") });
  }, [pretty.state]);

  // Suggest Prettify, once per comparison, when a file it handles looks minified.
  const suggestedFor = useRef("");
  useEffect(() => {
    if (mode !== "files" || prettyOn || !availability.ok) return;
    const key = `${sources.a.file?.path ?? ""}\0${sources.b.file?.path ?? ""}`;
    if (suggestedFor.current === key) return;
    if (longestLine(sources.a.text) <= LONG_LINE && longestLine(sources.b.text) <= LONG_LINE)
      return;
    suggestedFor.current = key;
    setNotice(
      (n) =>
        n ?? {
          kind: "info",
          text: MINIFIED_HINT,
          actions: [{ label: "Prettify", run: () => void setPrettifyRef.current(true) }],
        },
    );
  }, [
    mode,
    prettyOn,
    availability.ok,
    sources.a.file?.path,
    sources.b.file?.path,
    sources.a.text,
    sources.b.text,
  ]);

  // ---- Logging ---------------------------------------------------------------------------

  useEffect(() => {
    log.info("app", "Interface opened", {
      host: api.capabilities.nativeMenu ? "desktop" : "browser",
      window: `${innerWidth}x${innerHeight}`,
    });
    void api.logInfo().then((info) => {
      setLogLevel(info.level);
      setLogInfo(info);
    });
  }, []);

  /** Help > Debug Logging. */
  const toggleDebugLogging = async () => {
    const info = await api.setDebugLogging(logInfo?.level !== "debug");
    setLogLevel(info.level);
    setLogInfo(info);
    setNotice({
      kind: "info",
      text:
        info.level === "debug"
          ? `Debug logging is on, until you turn it off. The log is ${info.file ?? "unavailable"}.`
          : "Debug logging is off.",
    });
  };

  /** Help > Copy Diagnostic Info: versions, settings and the latest log entries, for a bug report. */
  const copyDiagnostics = async () => {
    const text = api.diagnostics().then((t) => {
      // After the host's summary, before its log entries.
      const [summary, ...rest] = t.split("\n\n");
      return [`${summary}\nInterface: ${navigator.userAgent}`, ...rest].join("\n\n");
    });
    try {
      // Safari only allows copying during the click, so the text is handed over as a promise.
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })),
          }),
        ]);
      } else await navigator.clipboard.writeText(await text);
      log.info("app", "Copied diagnostic info");
      setNotice({ kind: "info", text: "Diagnostic info copied. Paste it into your bug report." });
    } catch (err) {
      log.warn("app", "Could not copy diagnostic info", {}, err);
      setNotice({
        kind: "error",
        text: `Could not copy diagnostic info: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  // Anything that fails without its own handling (a request to a server that stopped, say)
  // still tells the user, instead of silently doing nothing.
  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent) => {
      log.error("app", "Unhandled rejection", {}, e.reason);
      const reason = e.reason instanceof Error ? e.reason.message : String(e.reason);
      setNotice({ kind: "error", text: `Something went wrong: ${reason}` });
    };
    // Errors nothing else caught are logged with their stacks.
    const onError = (e: ErrorEvent) => log.error("app", "Uncaught error", {}, e.error ?? e.message);
    window.addEventListener("unhandledrejection", onRejection);
    window.addEventListener("error", onError);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("error", onError);
    };
  }, []);

  /** Whether a command applies to what's on screen (for the in-page menu and shortcuts). */
  const commandEnabled = (command: Command): boolean => {
    switch (command) {
      case "compare-files":
      case "compare-folders":
      case "toggle-theme":
      case "toggle-debug-logging":
      case "open-logs-folder":
      case "copy-diagnostics":
      case "about":
        return true;
      case "refresh":
        return mode === "folders"
          ? !!folders.roots && !folders.folderBusy && !folders.folderRefreshing
          : mode === "files" && !!(sources.a.file || sources.b.file);
      case "toggle-prettify":
        return mode === "files" && (availability.ok || prettyOn);
      case "find":
        return mode === "files" && !prettyOn && !!cmp.view;
      case "save":
      case "save-as":
      case "save-left":
      case "save-right":
      case "undo":
      case "redo":
        // Greyed out (and their shortcuts swallowed) while the view is prettified.
        return mode === "files" && !prettyOn;
      default:
        return mode === "files";
    }
  };
  const isCommandEnabled = useRef(commandEnabled);
  isCommandEnabled.current = commandEnabled;

  // Keyboard shortcuts: all of them in the browser version; in the desktop app only those with
  // no menu item (its native menu handles the rest). Keys the editor already handled, and editing keys in other text fields, are left alone.
  // A shortcut that doesn't apply right now (or while a dialog is open) does nothing, like a
  // greyed-out menu item, rather than falling through to the browser: Cmd+S would otherwise
  // offer to save the web page, and F5 would reload it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const command = commandForKey(e, isMac);
      if (!command) return;
      // The desktop app's native menu handles its own shortcuts; the page only handles the
      // commands that have no menu item (F7, Shift+F7).
      if (api.capabilities.nativeMenu && !isShortcutOnly(command)) return;
      const target = e.target as HTMLElement;
      const inField =
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA") &&
        !target.classList.contains("input-proxy");
      if (inField && (command === "undo" || command === "redo" || command === "select-all")) return;
      // Let the browser provide its own Find when Delta cannot handle the shortcut.
      const modalOpen = !!document.querySelector(".modal-backdrop, dialog[open]");
      if (command === "find" && (modalOpen || !isCommandEnabled.current(command))) return;
      e.preventDefault();
      // A held key repeats; only editing and navigation should.
      if (
        e.repeat &&
        command !== "undo" &&
        command !== "redo" &&
        command !== "next-difference" &&
        command !== "previous-difference"
      )
        return;
      if (modalOpen || !isCommandEnabled.current(command)) return;
      onCommand.current(command);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Paths named on the command line: `delta a.txt b.txt` or `delta dirA dirB`.
  const launched = useRef(false);
  // The launch effect runs once; the refs always hold this render's handlers.
  const showFoldersRef = useRef(folders.showFolders);
  showFoldersRef.current = folders.showFolders;
  const openPathsRef = useRef(openPaths);
  openPathsRef.current = openPaths;
  useEffect(() => {
    if (launched.current) return; // effects run twice in development
    launched.current = true;
    void api.launchRequest().then((req) => {
      if (req.kind !== "none")
        log.info("app", "Opening what Delta was launched with", { kind: req.kind });
      if (req.kind === "folders") showFoldersRef.current({ left: req.left, right: req.right });
      if (req.kind === "files")
        void openPathsRef.current([req.left, req.right].filter((p): p is string => !!p));
    });
  }, []);

  // ---- Rendering -------------------------------------------------------------------------

  // The status lines under the panes, and what differs between the files beyond their text.
  const fileDetails = (side: Side): FileDetails | null => sources[side].file ?? null;
  const sideFacts = (side: Side) => ({
    details: fileDetails(side),
    trailingNewline: endsWithNewline(cmp.docs[side].lines),
    lines: fileLineCount(cmp.docs[side].lines),
  });
  const differs =
    mode === "files"
      ? conventionsDiffer(sideFacts("a"), sideFacts("b"))
      : { encoding: false, eol: false, newline: false };

  const noticeBar = notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />;
  const menuBar = !api.capabilities.nativeMenu && (
    <>
      <MenuBar
        enabled={commandEnabled}
        checked={(c) =>
          c === "toggle-debug-logging"
            ? logInfo?.level === "debug"
            : c === "toggle-prettify" && prettyOn && mode === "files"
        }
        onCommand={(c) => onCommand.current(c)}
      />
      {aboutOpen && <AboutDialog build={BUILD} onClose={() => setAboutOpen(false)} />}
    </>
  );
  if (mode === "folders" && folders.roots) {
    return (
      <div className="app">
        {menuBar}
        <FolderView
          leftRoot={folders.roots.left}
          rightRoot={folders.roots.right}
          result={folders.folderResult}
          busy={folders.folderBusy}
          refreshing={folders.folderRefreshing}
          autoUpdate={folders.autoUpdate}
          onAutoUpdateChange={folders.changeAutoUpdate}
          watchNote={folders.autoUpdate ? folders.watchNote : null}
          expanded={folders.expanded}
          onExpandedChange={folders.setExpanded}
          hideSame={folders.hideSame}
          onHideSameChange={(hide) => {
            log.info("folders", hide ? "Hiding identical entries" : "Showing identical entries");
            folders.setHideSame(hide);
          }}
          selected={folders.selected}
          onSelect={folders.setSelected}
          onBrowse={(side) => void folders.browseFolder(side)}
          onRescan={() => {
            log.info("folders", "Rescan");
            void folders.rescan();
          }}
          compareMode={folders.folderMode}
          onCompareModeChange={folders.changeFolderMode}
          ignoredFolderNames={folders.ignoredFolderNames}
          onIgnoredFolderNamesChange={folders.changeIgnoredFolderNames}
          progress={folders.folderProgress}
          onCancel={() => {
            log.info("folders", "Cancel pressed");
            void api.cancelFolderCompare();
          }}
          onOpen={(node) => void folders.openFromFolders(node)}
          onCopy={(node, from) => void folders.copyInFolders(node, from)}
          copying={
            folders.copying !== null
              ? {
                  relPath: folders.copying,
                  progress: folders.copyProgress,
                  onCancel: () => void api.cancelCopy(),
                }
              : null
          }
          onEntryContextMenu={folders.onEntryContextMenu}
          pickedKey={folders.picked ? `${folders.picked.side}:${folders.picked.relPath}` : null}
          onHome={goHome}
          theme={theme}
          onThemeChange={changeTheme}
          notice={noticeBar}
        />
        {folders.folderMenu && (
          <ContextMenu {...folders.folderMenu} onClose={() => folders.setFolderMenu(null)} />
        )}
      </div>
    );
  }

  if (mode === "start") {
    return (
      <div className="app">
        {menuBar}
        {noticeBar}
        <StartScreen
          onCompareFiles={() => void compareFiles()}
          onCompareFolders={() => void folders.compareFolders()}
          recents={recents.items}
          homeDir={recents.homeDir}
          onOpenRecent={(item) => void openRecent(item)}
          onForgetRecent={(item) => void forgetRecent(item)}
          resume={
            resumeMode === "folders" && folders.roots
              ? {
                  label: `${baseName(folders.roots.left)} ↔ ${baseName(folders.roots.right)}`,
                  run: resumeFolders,
                }
              : resumeMode === "files"
                ? {
                    label: `${sources.a.label} ↔ ${sources.b.label}`,
                    run: () => void resumeFiles(),
                  }
                : undefined
          }
          theme={theme}
          onToggleTheme={toggleTheme}
        />
      </div>
    );
  }

  return (
    <div className="app">
      {menuBar}
      <Toolbar
        onHome={goHome}
        onBackToFolders={folders.roots ? folders.backToFolders : undefined}
        whitespace={whitespace}
        onWhitespaceChange={(w) => {
          log.info("view", "Whitespace option changed", { whitespace: w });
          setWhitespace(w);
        }}
        ignoreCase={ignoreCase}
        onIgnoreCaseChange={(on) => {
          log.info("view", "Ignore case changed", { ignoreCase: on });
          setIgnoreCase(on);
        }}
        ignoreComments={ignoreComments}
        onIgnoreCommentsChange={(on) => {
          log.info("view", "Ignore comments changed", { ignoreComments: on });
          setIgnoreComments(on);
        }}
        commentsAvailable={commentExtension !== undefined}
        theme={theme}
        onThemeChange={changeTheme}
        stats={cmp.stats}
        identicalNote={identicalNote(differs)}
        onDifference={(direction) => view.current?.goToDifference(direction)}
        position={diffPosition}
        find={{
          inputRef: findInput,
          query: findQuery,
          onQueryChange: setFindQuery,
          position: findPosition,
          onFind: (direction) => view.current?.goToFind(direction),
          disabled: !commandEnabled("find"),
          disabledReason: prettyOn
            ? "Find is off while Prettify is on"
            : !cmp.view
              ? "Open a comparison to find"
              : undefined,
        }}
        busy={cmp.busy}
        elapsedMs={cmp.elapsedMs}
        canRefresh={watched.length > 0}
        prettify={{
          on: prettyOn,
          unavailable: availability.ok || prettyOn ? undefined : availability.reason,
          onToggle: () => void setPrettify(!prettyOn),
        }}
        onRefresh={() => {
          log.info("files", "Refresh pressed");
          void reload();
        }}
      />
      {prettyOn && (
        <PrettifyBar
          working={pretty.state.status !== "ready"}
          onTurnOff={() => void setPrettify(false)}
          onCancel={cancelPrettify}
        />
      )}
      {noticeBar}
      {cmp.error && <div className="error">Comparison failed: {cmp.error}</div>}
      {cmp.view && (
        <DiffView
          handleRef={view}
          docs={cmp.docs}
          labels={{ a: sources.a.label, b: sources.b.label }}
          fileDetails={{ a: fileDetails("a"), b: fileDetails("b") }}
          conventionsDiffer={differs}
          paths={{
            a: sources.a.file?.path ?? sources.a.missingPath,
            b: sources.b.file?.path ?? sources.b.missingPath,
          }}
          homeDir={recents.homeDir}
          placeholders={{
            a:
              sources.a.missingPath &&
              `This file is not in the left folder. Copy changes into this side and save to create it.`,
            b:
              sources.b.missingPath &&
              `This file is not in the right folder. Copy changes into this side and save to create it.`,
          }}
          rows={cmp.view.rows}
          blocks={cmp.view.blocks}
          fresh={cmp.view.fresh}
          options={options}
          theme={theme}
          onEdit={cmp.edit}
          onUndo={cmp.undo}
          onUndoSide={cmp.undoSide}
          canUndo={cmp.canUndo}
          isEdited={cmp.isEdited}
          onRedo={cmp.redo}
          onSealHistory={cmp.sealHistory}
          onSave={save}
          restoreScroll={restoreScroll}
          anchors={cmp.anchors}
          onAlign={cmp.align}
          onUnalign={cmp.unalign}
          onClearAlignments={cmp.clearAlignments}
          readOnly={prettyOn ? READ_ONLY : undefined}
          onLandedChange={setDiffPosition}
          findQuery={findQuery}
          onFindChange={setFindPosition}
        />
      )}
    </div>
  );
}

const MINIFIED_HINT =
  "This file looks minified. Prettify it for a readable comparison? (The view becomes read-only.)";

/** Length of the longest line, without splitting the text. */
function longestLine(text: string): number {
  let longest = 0;
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    const len = (end < 0 ? text.length : end) - start;
    if (len > longest) longest = len;
    if (end < 0) return longest;
    start = end + 1;
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}
