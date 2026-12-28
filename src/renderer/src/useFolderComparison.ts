import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import type {
  ComparisonKind,
  CopyProgress,
  FolderChange,
  FolderCompareMode,
  FolderCompareResult,
  FolderNode,
  FolderProgress,
  LoadedFile,
  ReadResult,
} from "../../shared/api";
import { folderIgnoreNames } from "../../shared/folderIgnores";
import type { MenuItem } from "./components/ContextMenu";
import type { TreeSide } from "./components/FolderView";
import type { NoticeState } from "./components/Notice";
import { log } from "./log";
import { entriesToRecompare, patchTree } from "./model/folderTree";
import type { Side } from "./model/rowModel";
import { api } from "./platform";
import { fromFile, newSourceId, type Source, sideName } from "./useComparison";

const SCAN_CANCELLED = "The folder comparison was cancelled.";
const FOLDER_MODE_KEY = "delta.folderCompareBy";
const FOLDER_IGNORES_KEY = "delta.ignoredFolderNames";
const FOLDER_AUTO_UPDATE_KEY = "delta.folderAutoUpdate";
/** Without watching, folders are rescanned at most this often (and less, for slow scans). */
const FOLDER_POLL_MS = 30_000;

/** What the window shows: the choice of comparison, two files, or two folders. */
export type Mode = "start" | "files" | "folders";

/** What the folder comparison needs from App: the mode switch, notices, and the file side. */
export interface FolderComparisonDeps {
  /** What the window shows; polling runs only while the folder list is up. */
  mode: Mode;
  setMode: (mode: Mode) => void;
  setResumeMode: (mode: "files" | "folders" | null) => void;
  setPrettyOn: (on: boolean) => void;
  setNotice: Dispatch<SetStateAction<NoticeState | null>>;
  /** Asks about unsaved file edits before leaving them; false if cancelled. */
  leaveFiles: () => Promise<boolean>;
  /** This render's showFiles, defined after the hook runs (it closes the folders itself). */
  showFilesRef: {
    current: (a: Source, b: Source, fromFolders?: boolean) => Promise<void>;
  };
  remember: (kind: ComparisonKind, left: string, right: string) => void;
  fileOrNotice: (r: ReadResult) => LoadedFile | null;
}

/** Everything App needs for the folder comparison: the state FolderView renders, and its actions. */
export interface AppFolderComparison {
  roots: { left: string; right: string } | null;
  folderResult: FolderCompareResult | null;
  folderBusy: boolean;
  folderRefreshing: boolean;
  folderProgress: FolderProgress | null;
  folderMode: FolderCompareMode;
  ignoredFolderNames: string[];
  changeIgnoredFolderNames: (names: string[]) => void;
  expanded: Set<string>;
  setExpanded: Dispatch<SetStateAction<Set<string>>>;
  hideSame: boolean;
  setHideSame: Dispatch<SetStateAction<boolean>>;
  selected: string | null;
  setSelected: Dispatch<SetStateAction<string | null>>;
  picked: { side: TreeSide; relPath: string; path: string; name: string } | null;
  folderMenu: { x: number; y: number; items: MenuItem[] } | null;
  setFolderMenu: Dispatch<SetStateAction<{ x: number; y: number; items: MenuItem[] } | null>>;
  copying: string | null;
  copyProgress: CopyProgress | null;
  autoUpdate: boolean;
  watchNote: string | null;
  showFolders: (r: { left: string; right: string }, fresh?: boolean) => Promise<void>;
  compareFolders: () => Promise<void>;
  browseFolder: (side: TreeSide) => Promise<void>;
  openFromFolders: (node: FolderNode) => Promise<void>;
  copyInFolders: (node: FolderNode, from: TreeSide) => Promise<void>;
  onEntryContextMenu: (node: FolderNode, clicked: TreeSide, x: number, y: number) => void;
  changeFolderMode: (mode: FolderCompareMode) => void;
  changeAutoUpdate: (on: boolean) => void;
  backToFolders: () => Promise<void>;
  /** Compares the folders. `quiet` keeps the current list on screen until the new result arrives. */
  rescan: (
    r?: { left: string; right: string } | null,
    mode?: FolderCompareMode,
    quiet?: boolean,
  ) => Promise<void>;
  /** Abandons a scan in flight, so its result can't overwrite what replaces it. */
  cancelScan: () => void;
  /** Notes that a file from the comparison was saved, so the list may be out of date. */
  markStale: () => void;
  /** Drops the folder comparison (cancelling its scan) for a plain file comparison. */
  closeFolders: () => void;
  /** Quietly rescans when a save made the list stale and watching isn't covering it. */
  rescanIfStale: () => void;
}

/**
 * The folder comparison: both trees, copying entries across, and keeping the result current
 * (watching both roots where possible, polling where not). App keeps the mode switch and
 * file comparisons; files opened from here can return to it.
 */
export function useFolderComparison(deps: FolderComparisonDeps): AppFolderComparison {
  const {
    mode,
    setMode,
    setResumeMode,
    setPrettyOn,
    setNotice,
    leaveFiles,
    showFilesRef,
    remember,
    fileOrNotice,
  } = deps;

  // Folder comparison. File comparisons opened from it can return to it.
  const [roots, setRoots] = useState<{ left: string; right: string } | null>(null);
  const [folderResult, setFolderResult] = useState<FolderCompareResult | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderRefreshing, setFolderRefreshing] = useState(false);
  /** Set when a file is saved after opening it from the folder comparison, whose result may now be out of date. */
  const folderStale = useRef(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [hideSame, setHideSame] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [folderMode, setFolderMode] = useState<FolderCompareMode>(() => {
    const saved = localStorage.getItem(FOLDER_MODE_KEY);
    return saved === "size-date" || saved === "date" ? saved : "contents";
  });
  const [ignoredFolderNames, setIgnoredFolderNames] = useState<string[]>(() => {
    try {
      return folderIgnoreNames(JSON.parse(localStorage.getItem(FOLDER_IGNORES_KEY) ?? "[]"));
    } catch {
      return [];
    }
  });
  /** A file chosen with "Select for comparison", waiting for the file to compare it with. */
  const [picked, setPicked] = useState<{
    side: TreeSide;
    relPath: string;
    path: string;
    name: string;
  } | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(
    null,
  );

  const [folderProgress, setFolderProgress] = useState<FolderProgress | null>(null);
  useEffect(() => api.onFolderProgress(setFolderProgress), []);
  /** Identifies the latest scan, so a superseded one can't overwrite newer results. */
  const scanId = useRef(0);

  /** Compares the folders. `quiet` keeps the current list on screen until the new result arrives. */
  const rescan = async (
    r = roots,
    mode = folderMode,
    quiet = false,
    names = ignoredFolderNames,
  ) => {
    if (!r) return;
    const id = ++scanId.current;
    folderStale.current = false;
    setFolderBusy(!quiet);
    setFolderRefreshing(quiet);
    setFolderProgress(null);
    setNotice((n) => (n?.text === SCAN_CANCELLED ? null : n));
    let result: FolderCompareResult;
    try {
      result = await api.compareFolders(r.left, r.right, mode, names);
    } catch (err) {
      // The request itself failed (the server stopped, say): never leave "Comparing…" up.
      log.error("folders", "The folder comparison request failed", {}, err);
      if (id === scanId.current) {
        setFolderBusy(false);
        setFolderRefreshing(false);
        setNotice({
          kind: "error",
          text: `The folder comparison failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }
    if (id !== scanId.current) return;
    setFolderBusy(false);
    setFolderRefreshing(false);
    if (!result.ok && result.cancelled) {
      // Keep whatever was on screen; the list explains how to scan again.
      setNotice({ kind: "info", text: SCAN_CANCELLED });
      return;
    }
    setFolderResult(result);
  };

  /** Abandons a scan in flight, so its late result can't overwrite what replaced it. */
  const cancelScan = () => {
    scanId.current++;
    void api.cancelFolderCompare();
  };

  const markStale = () => {
    folderStale.current = true;
  };

  /** Drops the folder comparison (cancelling its scan) for a plain file comparison. */
  const closeFolders = () => {
    // A folder comparison still scanning is no longer wanted.
    if (folderBusy || folderRefreshing) cancelScan();
    setRoots(null);
  };

  const changeFolderMode = (mode: FolderCompareMode) => {
    log.info("folders", "Compare by changed", { mode });
    setFolderMode(mode);
    localStorage.setItem(FOLDER_MODE_KEY, mode);
    void rescan(roots, mode);
  };

  const changeIgnoredFolderNames = (names: string[]) => {
    if (copying !== null || JSON.stringify(names) === JSON.stringify(ignoredFolderNames)) return;
    setIgnoredFolderNames(names);
    localStorage.setItem(FOLDER_IGNORES_KEY, JSON.stringify(names));
    setFolderResult(null);
    setSelected(null);
    setPicked(null);
    setFolderMenu(null);
    setNotice(null);
    pendingChanges.current = { paths: new Set(), overflow: false };
    void rescan(roots, folderMode, false, names);
  };

  const showFolders = async (r: { left: string; right: string }, fresh = true) => {
    if (!(await leaveFiles())) return;
    if (fresh) {
      setExpanded(new Set());
      setSelected(null);
      setFolderResult(null);
      setPicked(null);
      remember("folders", r.left, r.right);
    }
    log.info("folders", fresh ? "Opened a folder comparison" : "Reopened the folder comparison", {
      left: r.left,
      right: r.right,
      mode: folderMode,
    });
    setPrettyOn(false);
    setResumeMode(null);
    setRoots(r);
    setMode("folders");
    setNotice(null);
    void rescan(r);
  };

  /** Asks for a left and then a right folder. */
  const compareFolders = async () => {
    const left = await api.openFolderDialog("Choose the left folder");
    if (!left) return log.debug("folders", "No left folder chosen");
    const right = await api.openFolderDialog("Choose the right folder");
    if (!right) return log.debug("folders", "No right folder chosen");
    showFolders({ left, right });
  };

  const browseFolder = async (side: TreeSide) => {
    if (!roots) return;
    const picked = await api.openFolderDialog(`Choose the ${side} folder`);
    log.info("folders", picked ? `Chose another ${side} folder` : `No ${side} folder chosen`, {
      path: picked ?? undefined,
    });
    if (picked) showFolders({ ...roots, [side]: picked });
  };

  /** Opens a file from the folder tree; a side where it does not exist yet can be saved to create it. */
  const openFromFolders = async (node: FolderNode) => {
    if (!roots) return;
    if (node.left?.binary || node.right?.binary) {
      log.info("folders", "Refused to compare a binary file", { relPath: node.relPath });
      setNotice({
        kind: "error",
        text: `${node.name} is a binary file. Delta compares text files only.`,
      });
      return;
    }
    const read = async (root: string, present: boolean, side: Side): Promise<Source | null> => {
      const path = api.joinPath(root, pathOn(node, side === "a" ? "left" : "right"));
      if (!present) {
        return {
          id: newSourceId(),
          label: `${node.name} (not in the ${sideName(side)} folder)`,
          text: "",
          missingPath: path,
        };
      }
      const file = fileOrNotice(await api.readFile(path));
      return file && fromFile(file);
    };
    const [a, b] = await Promise.all([
      read(roots.left, !!node.left, "a"),
      read(roots.right, !!node.right, "b"),
    ]);
    if (a && b) await showFilesRef.current(a, b, true);
  };

  /** The entry being copied (one copy at a time), and its progress. */
  const [copying, setCopying] = useState<string | null>(null);
  const [copyProgress, setCopyProgress] = useState<CopyProgress | null>(null);
  useEffect(() => api.onCopyProgress(setCopyProgress), []);
  /**
   * The entry Delta itself is copying (and until when), so the folder watcher doesn't react to
   * the copy's own thousands of changes: the quiet rescan after it covers them.
   */
  const ownCopy = useRef<{ relPath: string; until: number } | null>(null);

  const copyInFolders = async (node: FolderNode, from: TreeSide) => {
    if (!roots || copying !== null) return;
    const to = from === "left" ? "right" : "left";
    const target = from === "left" ? node.right : node.left;
    if (target) {
      const replacing = target.kind === "dir" ? "folder" : "file";
      const source = from === "left" ? node.left : node.right;
      const ok = await api.confirm({
        message: `Replace the ${replacing} ${pathOn(node, to)} on the ${to} with the ${from} version?`,
        detail:
          target.kind === "dir" && source?.kind === "dir"
            ? replaceFolderDetail(node, from)
            : undefined,
        confirmLabel: "Replace",
      });
      log.info("folders", ok ? "Replace confirmed" : "Replace cancelled", {
        relPath: node.relPath,
        from,
      });
      if (!ok) return;
    }
    setCopyProgress(null);
    setCopying(node.relPath);
    ownCopy.current = { relPath: node.relPath, until: Infinity };
    let r: Awaited<ReturnType<typeof api.copyEntry>>;
    try {
      r = await api.copyEntry({
        leftRoot: roots.left,
        rightRoot: roots.right,
        relPath: node.relPath,
        rightRelPath: node.rightRelPath,
        ignoredFolderNames,
        from,
      });
    } finally {
      setCopying(null);
      // Its last changes reach the watcher a moment after it finishes.
      ownCopy.current = { relPath: node.relPath, until: Date.now() + 3000 };
    }
    if (!r.ok && r.cancelled)
      setNotice({
        kind: "info",
        text: `The copy of ${node.relPath} was cancelled; nothing was changed.`,
      });
    else if (!r.ok)
      setNotice({ kind: "error", text: `Could not copy ${node.relPath}: ${r.message}` });
    // Re-compare just what was copied and patch it into the list (milliseconds), instead of
    // rescanning both folders, which on a large tree takes seconds and showed nothing meanwhile.
    // If a scan is running, it waits and runs once that finishes.
    pendingChanges.current.paths.add(node.relPath);
    void applyChanges.current();
  };

  /** Compares any two files, keeping the way back to the folder comparison. */
  const compareFilePaths = async (leftPath: string, rightPath: string) => {
    const [l, r] = await Promise.all([api.readFile(leftPath), api.readFile(rightPath)]);
    const left = fileOrNotice(l);
    const right = fileOrNotice(r);
    if (left && right) await showFilesRef.current(fromFile(left), fromFile(right), true);
  };

  /**
   * Right-click menu for an entry in the folder tree. Every entry can be copied across; text
   * files can also be compared with any other file, staying on the side they were clicked on.
   */
  const onEntryContextMenu = (node: FolderNode, clicked: TreeSide, x: number, y: number) => {
    if (!roots) return;
    const opposite: TreeSide = clicked === "left" ? "right" : "left";
    const side = (clicked === "left" ? node.left : node.right) ? clicked : opposite;
    const entry = side === "left" ? node.left : node.right;
    if (!entry) return;
    const path = api.joinPath(side === "left" ? roots.left : roots.right, pathOn(node, side));
    const items: MenuItem[] = [];
    const copyItems: MenuItem[] = [
      {
        label: "Copy to the right ▶",
        run: () => void copyInFolders(node, "left"),
        disabled: !node.left || node.status === "same" || copying !== null,
      },
      {
        label: "Copy to the left ◀",
        run: () => void copyInFolders(node, "right"),
        disabled: !node.right || node.status === "same" || copying !== null,
      },
    ];
    if (entry.kind === "dir") {
      setFolderMenu({ x, y, items: copyItems });
      return;
    }
    if (entry.binary) {
      items.push({
        label: `${node.name} is a binary file and can't be compared`,
        run: () => {},
        disabled: true,
      });
    } else {
      const counterpart = side === "left" ? node.right : node.left;
      if (counterpart?.kind === "file" && !counterpart.binary) {
        items.push({ label: "Compare left and right", run: () => void openFromFolders(node) });
      }
      if (picked && picked.path !== path) {
        const p = picked;
        items.push({
          label: `Compare with “${p.name}” (${p.side})`,
          run: () => {
            setPicked(null);
            setNotice(null);
            // Files from different columns keep their columns; otherwise the selected one goes left.
            if (p.side === "right" && side === "left") void compareFilePaths(path, p.path);
            else void compareFilePaths(p.path, path);
          },
        });
      }
      items.push({
        label: "Compare with a file…",
        run: async () => {
          const chosen = await api.openFileDialog(`Choose a file to compare with ${node.name}`);
          const other = chosen && fileOrNotice(chosen);
          if (!other) return;
          if (side === "left") await compareFilePaths(path, other.path);
          else await compareFilePaths(other.path, path);
        },
      });
      items.push(
        picked?.path === path
          ? {
              label: "Clear selection for comparison",
              run: () => {
                setPicked(null);
                setNotice(null);
              },
            }
          : {
              label: `Select “${node.name}” for comparison`,
              run: () => {
                log.info("folders", "Selected a file for comparison", { path });
                setPicked({ side, relPath: node.relPath, path, name: node.name });
                setNotice({
                  kind: "info",
                  text: `“${node.name}” is selected. Right-click another file and choose Compare with “${node.name}”.`,
                  actions: [
                    {
                      label: "Clear",
                      run: () => {
                        setPicked(null);
                        setNotice(null);
                      },
                    },
                  ],
                });
              },
            },
      );
    }
    setFolderMenu({ x, y, items: [...items, ...copyItems] });
  };

  /** Returns to the folder comparison as it was, rescanning in the background only if a file was saved. */
  const backToFolders = async () => {
    if (!roots || !(await leaveFiles())) return;
    log.info("folders", "Back to the folder comparison", {
      rescan: folderStale.current || undefined,
    });
    setPrettyOn(false);
    if (!folderResult?.ok) return showFolders(roots, false);
    setResumeMode(null);
    setMode("folders");
    setNotice(null);
    rescanIfStale();
  };

  // ---- Keeping the folder comparison current ------------------------------------------------
  //
  // While a folder comparison is open (also while a file from it is shown), both roots are
  // watched; changed entries are re-compared and patched into the tree in place, keeping
  // expansion, selection and scroll. Too many at once, or anything unplaceable, means one
  // quiet full rescan. Where watching isn't possible, a quiet rescan runs on a timer instead.

  const [autoUpdate, setAutoUpdate] = useState(
    () => localStorage.getItem(FOLDER_AUTO_UPDATE_KEY) !== "off",
  );
  const changeAutoUpdate = (on: boolean) => {
    log.info("folders", on ? "Automatic updates on" : "Automatic updates off");
    localStorage.setItem(FOLDER_AUTO_UPDATE_KEY, on ? "on" : "off");
    setAutoUpdate(on);
  };
  /** Why outside changes aren't being watched for (and are checked on a timer instead). */
  const [watchNote, setWatchNote] = useState<string | null>(null);
  const watchingFolders = useRef(false);
  const pendingChanges = useRef<{ paths: Set<string>; overflow: boolean }>({
    paths: new Set(),
    overflow: false,
  });
  const updatingFolders = useRef(false);
  const latestFolderResult = useRef(folderResult);
  latestFolderResult.current = folderResult;

  // Watching starts once a scan has finished, and carries on if a later one fails: a compared
  // folder that's deleted and put back (or replaced) brings the comparison back by itself.
  const folderScanned = !!folderResult;
  useEffect(() => {
    setWatchNote(null);
    if (!roots || !autoUpdate || !folderScanned) return;
    let current = true;
    void api
      .watchFolders({ ...roots, ignoredFolderNames })
      .then((r) => {
        if (!current) return;
        watchingFolders.current = r.ok;
        if (!r.ok)
          setWatchNote(
            `Not watching for changes made elsewhere (${r.message}), so the folders are rescanned periodically.`,
          );
      })
      .catch(() => {});
    return () => {
      current = false;
      watchingFolders.current = false;
      void api.watchFolders(null).catch(() => {});
    };
  }, [roots, autoUpdate, folderScanned, ignoredFolderNames]);

  /** Applies the outside changes collected so far, unless a scan or another update is running. */
  const applyFolderChanges = async () => {
    if (!roots || updatingFolders.current || folderBusy || folderRefreshing) return;
    const { paths, overflow } = pendingChanges.current;
    if (!overflow && paths.size === 0) return;
    pendingChanges.current = { paths: new Set(), overflow: false };
    const entries = overflow ? [""] : entriesToRecompare([...paths]);
    const current = latestFolderResult.current;
    if (!current?.ok || entries[0] === "") {
      log.info("folders", "Many changes made elsewhere: scanning again", { overflow });
      return void rescan(roots, folderMode, true);
    }
    updatingFolders.current = true;
    setFolderRefreshing(true);
    const id = scanId.current;
    let scanAgain = false;
    try {
      const r = await api.compareFolderEntries(
        roots.left,
        roots.right,
        entries,
        folderMode,
        ignoredFolderNames,
      );
      // A full scan started meanwhile covers these changes.
      if (id !== scanId.current) return;
      const base = latestFolderResult.current;
      const root = r.ok && base?.ok ? patchTree(base.root, r.updates) : null;
      if (!root || !base?.ok) scanAgain = true;
      else {
        setFolderResult({ ...base, root });
        log.info("folders", "Updated after changes made elsewhere", { entries: entries.length });
      }
    } catch {
      scanAgain = true;
    } finally {
      updatingFolders.current = false;
      setFolderRefreshing(false);
    }
    if (scanAgain) void rescan(roots, folderMode, true);
  };

  /** This render's `applyFolderChanges`, for callers that started in an earlier render (a copy). */
  const applyChanges = useRef(applyFolderChanges);
  applyChanges.current = applyFolderChanges;

  const onFolderChange = useRef<(change: FolderChange) => void>(() => {});
  onFolderChange.current = (change: FolderChange) => {
    if ("error" in change) {
      watchingFolders.current = false;
      setWatchNote(
        `Stopped watching for changes made elsewhere (${change.error}), so the folders are rescanned periodically.`,
      );
      return;
    }
    // Changes from Delta's own copy are covered by the rescan that follows it.
    const own =
      ownCopy.current && Date.now() < ownCopy.current.until ? ownCopy.current.relPath : null;
    const ours = (p: string) => own !== null && (p === own || p.startsWith(`${own}/`));
    if ("overflow" in change) {
      if (own === null) pendingChanges.current.overflow = true;
    } else for (const p of change.paths) if (!ours(p)) pendingChanges.current.paths.add(p);
    void applyFolderChanges();
  };
  useEffect(() => api.onFolderChanged((c) => onFolderChange.current(c)), []);
  // Changes that arrived during a scan or an update are applied once it finishes.
  // The ref holds this render's function; the plain function is re-created each render.
  useEffect(() => {
    if (!folderBusy && !folderRefreshing) void applyChanges.current();
  }, [folderBusy, folderRefreshing]);

  // Without watching: a quiet rescan on a timer while the folder list is showing, less often
  // for folders that take long to scan.
  const pollFolders = useRef(() => {});
  pollFolders.current = () => {
    if (roots && mode === "folders" && !document.hidden && !folderBusy && !folderRefreshing)
      void rescan(roots, folderMode, true);
  };
  const lastScanMs = folderResult?.ok ? folderResult.elapsedMs : 0;
  useEffect(() => {
    if (!watchNote || !autoUpdate) return;
    const timer = window.setInterval(
      () => pollFolders.current(),
      Math.max(FOLDER_POLL_MS, 10 * lastScanMs),
    );
    return () => window.clearInterval(timer);
  }, [watchNote, autoUpdate, lastScanMs]);

  /** Quietly rescans when a save made the list stale and watching isn't covering it. */
  function rescanIfStale() {
    if (folderStale.current && !watchingFolders.current) void rescan(roots, folderMode, true);
  }

  return {
    roots,
    folderResult,
    folderBusy,
    folderRefreshing,
    folderProgress,
    folderMode,
    ignoredFolderNames,
    changeIgnoredFolderNames,
    expanded,
    setExpanded,
    hideSame,
    setHideSame,
    selected,
    setSelected,
    picked,
    folderMenu,
    setFolderMenu,
    copying,
    copyProgress,
    autoUpdate,
    watchNote,
    showFolders,
    compareFolders,
    browseFolder,
    openFromFolders,
    copyInFolders,
    onEntryContextMenu,
    changeFolderMode,
    changeAutoUpdate,
    backToFolders,
    rescan,
    cancelScan,
    markStale,
    closeFolders,
    rescanIfStale,
  };
}

/** The entry's path as that side spells it. */
const pathOn = (node: FolderNode, side: TreeSide) =>
  side === "right" ? (node.rightRelPath ?? node.relPath) : node.relPath;

/**
 * What replacing a folder will do: visible contents match the source. Ignored entries
 * stay in place, so a folder holding them can remain even when its visible contents go.
 */
function replaceFolderDetail(node: FolderNode, from: TreeSide): string {
  const to = from === "left" ? "right" : "left";
  const onlyOnTarget: string[] = [];
  const walk = (n: FolderNode) => {
    for (const c of n.children ?? []) {
      const inSource = from === "left" ? c.left : c.right;
      const inTarget = from === "left" ? c.right : c.left;
      // List the visible folder once, rather than listing all its visible descendants.
      if (inTarget && !inSource)
        onlyOnTarget.push(
          c.relPath.slice(node.relPath.length + 1) + (inTarget.kind === "dir" ? "/" : ""),
        );
      else if (inSource && inTarget && c.children) walk(c);
    }
  };
  walk(node);
  const match = `Changed files on the ${to} will be overwritten. Ignored items stay in place, along with any folders needed to hold them.`;
  if (onlyOnTarget.length === 0) return match;
  const shown =
    onlyOnTarget.slice(0, 5).join(", ") +
    (onlyOnTarget.length > 5 ? ` and ${onlyOnTarget.length - 5} more` : "");
  const items =
    onlyOnTarget.length === 1
      ? "This visible item is"
      : `These ${onlyOnTarget.length} visible items are`;
  return `${match} ${items} only on the ${to} and will be deleted: ${shown}.`;
}
