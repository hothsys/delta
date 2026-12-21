import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareEntries, compareFolders, copyEntry } from "../../src/node/folders";
import {
  type FolderChangeSubscriber,
  folderWatchCount,
  MAX_BATCH_PATHS,
  MISSING_ROOT_POLL_MS,
  watchFolders,
} from "../../src/node/folderWatch";
import type { FolderChange } from "../../src/shared/api";

// Delegate to the real OS watcher; only the replacement fixture attaches a trace listener.
const nativeWatchTap = vi.hoisted(() => ({
  onStart: undefined as ((path: unknown, watcher: import("node:fs").FSWatcher) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    watch: (...args: Parameters<typeof real.watch>) => {
      const watcher = real.watch(...args);
      nativeWatchTap.onStart?.(args[0], watcher);
      return watcher;
    },
  };
});

function roots() {
  const base = mkdtempSync(join(tmpdir(), "delta-fwatch-"));
  const left = join(base, "L");
  const right = join(base, "R");
  for (const d of [left, right, join(left, "sub"), join(right, "sub")])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(left, "a.txt"), "a");
  writeFileSync(join(right, "a.txt"), "a");
  writeFileSync(join(left, "sub/b.txt"), "b");
  writeFileSync(join(right, "sub/b.txt"), "b");
  return { left, right };
}

/** A subscriber collecting batches, like a window or a tab's event stream. */
function subscriber() {
  const batches: FolderChange[] = [];
  let close = () => {};
  const s: FolderChangeSubscriber = {
    send: (c) => batches.push(c),
    closed: () => false,
    onClose: (l) => (close = l),
  };
  const paths = () => new Set(batches.flatMap((b) => ("paths" in b ? b.paths : [])));
  return { s, batches, paths, close: () => close() };
}

const until = async (test: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!test() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  return test();
};

// Follow the two update paths used by the folder comparison: re-compare a named entry,
// or rescan the roots when the watcher cannot supply paths. Do neither without a new batch.
const waitForCreatedFile = async (
  batches: FolderChange[],
  seen: number,
  left: string,
  right: string,
  name: string,
  ms = 5000,
) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const end = batches.length;
    for (const change of batches.slice(seen, end)) {
      if ("paths" in change && change.paths.includes(name)) {
        const result = await compareEntries(left, right, [name], "contents");
        if (result.ok && result.updates.some((entry) => entry.node?.status === "right-only")) {
          return true;
        }
      } else if ("overflow" in change) {
        const result = await compareFolders(left, right, "contents");
        if (
          result.ok &&
          result.root.children?.some((n) => n.name === name && n.status === "right-only")
        ) {
          return true;
        }
      }
    }
    seen = end;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((done) => setTimeout(done, Math.min(50, remaining)));
  }
};

const opened: FolderChangeSubscriber[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) watchFolders(s, null);
});

describe("compareEntries", () => {
  it("re-compares just the given entries, after edits, creations and deletions on either side", async () => {
    const { left, right } = roots();
    writeFileSync(join(right, "a.txt"), "changed");
    writeFileSync(join(left, "sub/new.txt"), "n");
    rmSync(join(right, "sub/b.txt"));
    const r = await compareEntries(
      left,
      right,
      ["a.txt", "sub/new.txt", "sub/b.txt", "missing.txt"],
      "contents",
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const by = Object.fromEntries(r.updates.map((u) => [u.relPath, u.node?.status ?? null]));
    expect(by).toEqual({
      "a.txt": "different",
      "sub/new.txt": "left-only",
      "sub/b.txt": "left-only",
      "missing.txt": null,
    });
  });

  it("compares a folder with everything in it", async () => {
    const { left, right } = roots();
    writeFileSync(join(right, "sub/b.txt"), "other");
    const r = await compareEntries(left, right, ["sub"], "contents");
    expect(r.ok && r.updates[0].node).toMatchObject({
      status: "different",
      children: [{ name: "b.txt", status: "different" }],
    });
  });

  it("refuses the roots themselves and paths outside them", async () => {
    const { left, right } = roots();
    expect((await compareEntries(left, right, [""], "contents")).ok).toBe(false);
    expect((await compareEntries(left, right, ["../x"], "contents")).ok).toBe(false);
  });
});

describe("watchFolders", () => {
  it("reports outside changes in either root, batched, as paths relative to the roots", async () => {
    const { left, right } = roots();
    const sub = subscriber();
    opened.push(sub.s);
    expect(watchFolders(sub.s, [left, right])).toBeNull();
    await new Promise((r) => setTimeout(r, 200)); // let the system's watch settle
    writeFileSync(join(right, "a.txt"), "edited elsewhere");
    writeFileSync(join(left, "sub/new.txt"), "created");
    renameSync(join(right, "sub/b.txt"), join(right, "sub/renamed.txt"));
    expect(
      await until(() =>
        ["a.txt", "sub/new.txt", "sub/b.txt", "sub/renamed.txt"].every((p) => sub.paths().has(p)),
      ),
    ).toBe(true);
    // Several changes close together arrive as few batches, not one per event.
    expect(sub.batches.length).toBeLessThanOrEqual(3);
  });

  it("ignores .git and .DS_Store, as the comparison does", async () => {
    const { left, right } = roots();
    mkdirSync(join(left, ".git"));
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(left, ".git/HEAD"), "ref");
    writeFileSync(join(left, ".DS_Store"), "x");
    writeFileSync(join(left, "a.txt"), "real change");
    expect(await until(() => sub.paths().has("a.txt"))).toBe(true);
    expect([...sub.paths()].some((p) => p.includes(".git") || p.includes(".DS_Store"))).toBe(false);
  });

  it("filters churn inside exact ignored folder names on both sides, not same-named files", async () => {
    const { left, right } = roots();
    mkdirSync(join(left, "sub/cache"));
    mkdirSync(join(right, "sub/cache"));
    mkdirSync(join(right, "sub/another/Cache"), { recursive: true });
    writeFileSync(join(right, "cache"), "normal file");
    const sub = subscriber();
    opened.push(sub.s);
    expect(watchFolders(sub.s, [left, right], ["cache"])).toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(left, "sub/cache/left.txt"), "generated");
    writeFileSync(join(right, "sub/cache/right.txt"), "generated");
    writeFileSync(join(right, "sub/another/Cache/visible.txt"), "visible");
    writeFileSync(join(right, "cache"), "edit normal file");
    expect(
      await until(
        () => sub.paths().has("cache") && sub.paths().has("sub/another/Cache/visible.txt"),
      ),
    ).toBe(true);
    expect([...sub.paths()].some((path) => path.startsWith("sub/cache/"))).toBe(false);
  });

  it('turns a burst of thousands of changes into one "too many" batch', async () => {
    const { left, right } = roots();
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    mkdirSync(join(left, "many"));
    for (let i = 0; i <= MAX_BATCH_PATHS + 50; i++)
      writeFileSync(join(left, "many", `f${i}.txt`), "x");
    expect(await until(() => sub.batches.some((b) => "overflow" in b), 10000)).toBe(true);
  });

  it("sees Delta’s own copies too (the update is the same as a rescan would find)", async () => {
    const { left, right } = roots();
    writeFileSync(join(left, "only-left.txt"), "x");
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    await copyEntry({ leftRoot: left, rightRoot: right, relPath: "only-left.txt", from: "left" });
    expect(await until(() => sub.paths().has("only-left.txt"))).toBe(true);
  });

  it("stops when asked, when replaced, and when its window or tab goes away", () => {
    const { left, right } = roots();
    const a = subscriber();
    const b = subscriber();
    const before = folderWatchCount();
    watchFolders(a.s, [left, right]);
    watchFolders(a.s, [left, right]); // replacing: still one watch for this owner
    watchFolders(b.s, [left]);
    expect(folderWatchCount()).toBe(before + 2);
    watchFolders(a.s, null);
    expect(folderWatchCount()).toBe(before + 1);
    b.close();
    expect(folderWatchCount()).toBe(before);
  });

  // Deleting a compared folder and putting one back under the same name (or Finder's Replace)
  // is reported as one change to the root itself, with nothing about what's inside.
  it("asks for a full rescan when a compared folder is replaced, and watches the new one", async () => {
    const { left, right } = roots();
    const staged = join(right, "../staged");
    mkdirSync(staged);
    writeFileSync(join(staged, "from-elsewhere.txt"), "x");
    const sub = subscriber();
    opened.push(sub.s);
    const started = performance.now();
    const trace: string[] = [];
    const mark = (event: string) => {
      trace.push(`${Math.round(performance.now() - started)}ms ${event}`);
      if (trace.length > 48) trace.shift();
    };
    let rightGeneration = 0;
    nativeWatchTap.onStart = (path, watcher) => {
      if (path !== right) return;
      const generation = ++rightGeneration;
      mark(`right watch ${generation} registered`);
      watcher.on("change", (_event, name) => {
        const kind =
          name === null || name === ""
            ? "unnamed"
            : String(name) === "later.txt"
              ? "later.txt"
              : "other";
        mark(`right watch ${generation} native event: ${kind}`);
      });
    };
    const collect = sub.s.send;
    sub.s.send = (batch) => {
      const kind =
        "overflow" in batch
          ? "rescan"
          : "error" in batch
            ? "error"
            : batch.paths.includes("later.txt")
              ? "later.txt"
              : "other";
      mark(`subscriber batch: ${kind}`);
      collect(batch);
    };
    try {
      watchFolders(sub.s, [left, right]);
      await new Promise((r) => setTimeout(r, 200));
      rmSync(right, { recursive: true });
      renameSync(staged, right);
      mark("right folder replaced");
      expect(await until(() => sub.batches.some((b) => "overflow" in b)), trace.join("; ")).toBe(
        true,
      );
      const seen = sub.batches.length;
      writeFileSync(join(right, "later.txt"), "edited in the new folder");
      mark("later.txt written");
      const updated = await waitForCreatedFile(sub.batches, seen, left, right, "later.txt");
      mark(`comparison observed new file: ${updated}`);
      expect(updated, trace.join("; ")).toBe(true);
    } finally {
      nativeWatchTap.onStart = undefined;
      if (process.platform === "darwin" || process.env.DELTA_WATCH_TRACE === "1") {
        console.info(`Replacement watcher trace: ${trace.join("; ")}`);
      }
    }
  }, 15000);

  it.each<{
    label: string;
    batches: FolderChange[];
    file: boolean;
    seen: number;
    updated: boolean;
  }>([
    {
      label: "named entry",
      batches: [{ paths: ["later.txt"] }],
      file: true,
      seen: 0,
      updated: true,
    },
    {
      label: "post-write rescan",
      batches: [{ overflow: true }],
      file: true,
      seen: 0,
      updated: true,
    },
    {
      label: "only the initial rescan",
      batches: [{ overflow: true }],
      file: true,
      seen: 1,
      updated: false,
    },
    {
      label: "unrelated path",
      batches: [{ paths: ["a.txt"] }],
      file: true,
      seen: 0,
      updated: false,
    },
    { label: "no watcher notification", batches: [], file: true, seen: 0, updated: false },
    {
      label: "rescan missing the file",
      batches: [{ overflow: true }],
      file: false,
      seen: 0,
      updated: false,
    },
  ])(
    "requires a watcher-driven comparison result: $label",
    async ({ batches, file, seen, updated }) => {
      const { left, right } = roots();
      try {
        if (file) writeFileSync(join(right, "later.txt"), "edited in the new folder");
        expect(await waitForCreatedFile(batches, seen, left, right, "later.txt", 0)).toBe(updated);
      } finally {
        rmSync(join(left, ".."), { recursive: true, force: true });
      }
    },
  );

  // Moving a compared folder aside (rename, not delete) is reported differently per system:
  // Linux sends one nameless event and the old watch then goes silent.
  it("when a compared folder is moved aside, rescans, and watches it again once it is back", async () => {
    const { left, right } = roots();
    const away = join(right, "../moved-aside");
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    renameSync(right, away);
    expect(await until(() => sub.batches.some((b) => "overflow" in b))).toBe(true);
    renameSync(away, right);
    expect(
      await until(
        () => sub.batches.filter((b) => "overflow" in b).length >= 2,
        MISSING_ROOT_POLL_MS + 3000,
      ),
    ).toBe(true);
    writeFileSync(join(right, "again.txt"), "x");
    expect(
      await until(() => sub.batches.some((b) => "paths" in b && b.paths.includes("again.txt"))),
    ).toBe(true);
  }, 15000);

  it("when a compared folder is deleted, rescans, then rescans again once it is back", async () => {
    const { left, right } = roots();
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    rmSync(right, { recursive: true });
    expect(await until(() => sub.batches.some((b) => "overflow" in b))).toBe(true);
    await new Promise((r) => setTimeout(r, 1000)); // the deletion's events settle
    const seen = sub.batches.length;
    await new Promise((r) => setTimeout(r, 2 * MISSING_ROOT_POLL_MS + 300));
    expect(sub.batches.length, "nothing more while it is gone").toBe(seen);
    mkdirSync(right);
    writeFileSync(join(right, "a.txt"), "back");
    expect(
      await until(
        () => sub.batches.slice(seen).some((b) => "overflow" in b),
        MISSING_ROOT_POLL_MS + 3000,
      ),
    ).toBe(true);
    const after = sub.batches.length;
    writeFileSync(join(right, "later.txt"), "x");
    expect(
      await until(() =>
        sub.batches.slice(after).some((b) => "paths" in b && b.paths.includes("later.txt")),
      ),
    ).toBe(true);
  }, 20000);

  it("waits for a folder that does not exist yet, and rescans when it appears", async () => {
    const { left } = roots();
    const later = join(left, "../not-yet");
    const sub = subscriber();
    opened.push(sub.s);
    expect(watchFolders(sub.s, [left, later])).toBeNull();
    mkdirSync(later);
    expect(
      await until(() => sub.batches.some((b) => "overflow" in b), MISSING_ROOT_POLL_MS + 3000),
    ).toBe(true);
  });

  it("keeps reporting changes inside the folders normally (no rescan for ordinary edits)", async () => {
    const { left, right } = roots();
    const sub = subscriber();
    opened.push(sub.s);
    watchFolders(sub.s, [left, right]);
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(right, "a.txt"), "edited");
    expect(await until(() => sub.paths().has("a.txt"))).toBe(true);
    expect(sub.batches.some((b) => "overflow" in b)).toBe(false);
  });
});
