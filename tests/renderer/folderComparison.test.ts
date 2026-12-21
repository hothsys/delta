// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderComparisonDeps, Mode } from "../../src/renderer/src/useFolderComparison";
import type { EntryInfo, FolderCompareResult, FolderNode } from "../../src/shared/api";

// The hook talks to the host through this fake; every method it uses is here.
const api = vi.hoisted(() => ({
  compareFolders: vi.fn(),
  compareFolderEntries: vi.fn(),
  copyEntry: vi.fn(),
  cancelFolderCompare: vi.fn(() => Promise.resolve()),
  cancelCopy: vi.fn(() => Promise.resolve()),
  watchFolders: vi.fn(
    (): Promise<{ ok: true } | { ok: false; message: string }> => Promise.resolve({ ok: true }),
  ),
  onFolderChanged: vi.fn(() => () => {}),
  onFolderProgress: vi.fn(() => () => {}),
  onCopyProgress: vi.fn(() => () => {}),
  openFolderDialog: vi.fn(() => Promise.resolve(null)),
  openFileDialog: vi.fn(() => Promise.resolve(null)),
  readFile: vi.fn(),
  joinPath: vi.fn((root: string, rel: string) => `${root}/${rel}`),
  confirm: vi.fn(() => Promise.resolve(true)),
  log: vi.fn(),
}));
vi.mock("../../src/renderer/src/platform", () => ({ api }));

const { useFolderComparison } = await import("../../src/renderer/src/useFolderComparison");

const file = (size: number, mtimeMs = 0): EntryInfo => ({ kind: "file", size, mtimeMs });

/** One file, different on the two sides. */
const tree = (status: "same" | "different" = "different"): FolderNode => ({
  name: "",
  relPath: "",
  status,
  left: { kind: "dir", size: 0, mtimeMs: 0 },
  right: { kind: "dir", size: 0, mtimeMs: 0 },
  children: [{ name: "a.txt", relPath: "a.txt", status, left: file(3), right: file(5) }],
});

const scanResult = (status: "same" | "different" = "different"): FolderCompareResult => ({
  ok: true,
  root: tree(status),
  leftRoot: "/l",
  rightRoot: "/r",
  elapsedMs: 1,
});

function makeDeps(overrides: Partial<FolderComparisonDeps> = {}): FolderComparisonDeps {
  return {
    mode: "folders" as Mode,
    setMode: vi.fn(),
    setResumeMode: vi.fn(),
    setPrettyOn: vi.fn(),
    setNotice: vi.fn(),
    leaveFiles: vi.fn(() => Promise.resolve(true)),
    showFilesRef: { current: vi.fn(() => Promise.resolve()) },
    remember: vi.fn(),
    fileOrNotice: vi.fn((r) => (r.ok ? r.file : null)),
    ...overrides,
  };
}

function setup(deps: FolderComparisonDeps = makeDeps()) {
  return renderHook(() => useFolderComparison(deps));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.compareFolders.mockResolvedValue(scanResult());
  api.watchFolders.mockResolvedValue({ ok: true });
  localStorage.clear();
});

describe("useFolderComparison", () => {
  it("scans on showFolders and exposes the result", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.showFolders({ left: "/l", right: "/r" });
    });
    expect(api.compareFolders).toHaveBeenCalledWith("/l", "/r", "contents", []);
    expect(result.current.roots).toEqual({ left: "/l", right: "/r" });
    expect(result.current.folderResult).toEqual(scanResult());
    expect(result.current.folderBusy).toBe(false);
  });

  it("after a copy, re-compares just the copied entry and patches it in, without a full rescan", async () => {
    api.copyEntry.mockResolvedValue({ ok: true });
    api.compareFolderEntries.mockResolvedValue({
      ok: true,
      updates: [
        {
          relPath: "a.txt",
          node: { name: "a.txt", relPath: "a.txt", status: "same", left: file(5), right: file(5) },
        },
      ],
    });
    const { result } = setup();
    await act(async () => {
      await result.current.showFolders({ left: "/l", right: "/r" });
    });
    const node = tree().children![0];
    await act(async () => {
      await result.current.copyInFolders(node, "left");
    });
    expect(api.copyEntry).toHaveBeenCalledWith({
      leftRoot: "/l",
      rightRoot: "/r",
      relPath: "a.txt",
      ignoredFolderNames: [],
      from: "left",
    });
    // The patch path: one re-compare of the copied entry, and no second full scan.
    expect(api.compareFolderEntries).toHaveBeenCalledWith("/l", "/r", ["a.txt"], "contents", []);
    expect(api.compareFolders).toHaveBeenCalledTimes(1);
    const res = result.current.folderResult;
    expect(res?.ok && res.root.children![0].status).toBe("same");
    expect(res?.ok && res.root.status).toBe("same");
  });

  it("forwards one persisted ignore list through full scans, watching, copies and patches", async () => {
    api.copyEntry.mockResolvedValue({ ok: true });
    api.compareFolderEntries.mockResolvedValue({ ok: true, updates: [] });
    const { result } = setup();
    await act(async () => result.current.showFolders({ left: "/l", right: "/r" }));
    await act(async () => result.current.changeIgnoredFolderNames(["cache"]));
    expect(localStorage.getItem("delta.ignoredFolderNames")).toBe('["cache"]');
    expect(api.compareFolders).toHaveBeenLastCalledWith("/l", "/r", "contents", ["cache"]);
    expect(api.watchFolders).toHaveBeenLastCalledWith({
      left: "/l",
      right: "/r",
      ignoredFolderNames: ["cache"],
    });
    await act(async () => result.current.copyInFolders(tree().children![0], "left"));
    expect(api.copyEntry).toHaveBeenLastCalledWith(
      expect.objectContaining({ ignoredFolderNames: ["cache"] }),
    );
    expect(api.compareFolderEntries).toHaveBeenLastCalledWith("/l", "/r", ["a.txt"], "contents", [
      "cache",
    ]);
  });

  it("rescanIfStale only rescans after markStale", async () => {
    // Watching covers changes by itself; the stale rescan is for when it is not running.
    api.watchFolders.mockResolvedValue({ ok: false, message: "no watcher" });
    const { result } = setup();
    await act(async () => {
      await result.current.showFolders({ left: "/l", right: "/r" });
    });
    expect(api.compareFolders).toHaveBeenCalledTimes(1);
    act(() => result.current.rescanIfStale());
    expect(api.compareFolders).toHaveBeenCalledTimes(1);
    await act(async () => {
      result.current.markStale();
      result.current.rescanIfStale();
      // Let the quiet rescan settle.
      await Promise.resolve();
    });
    expect(api.compareFolders).toHaveBeenCalledTimes(2);
  });
});
