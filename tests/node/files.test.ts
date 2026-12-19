import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  countEols,
  decode,
  dominantEol,
  encode,
  isAscii,
  readTextFile,
  writeFileAtomic,
  writeTextFile,
} from "../../src/node/files";
import type { TextEncoding } from "../../src/shared/api";

describe("decode / encode", () => {
  it.each<[TextEncoding, string]>([
    ["utf8", "héllo wörld ✓\n"],
    ["utf8-bom", "with bom\r\n"],
    ["utf16le", "little ✓"],
    ["utf16be", "big ✓"],
  ])("round-trips %s", (encoding, text) => {
    const bytes = encode(text, encoding);
    expect(decode(bytes)).toEqual({ text, encoding });
    expect(encode(decode(bytes)!.text, encoding).equals(bytes)).toBe(true);
  });

  it("falls back to Latin-1 for invalid UTF-8 and keeps the bytes intact", () => {
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
    const d = decode(bytes)!;
    expect(d).toEqual({ text: "café\n", encoding: "latin1" });
    expect(encode(d.text, "latin1").equals(bytes)).toBe(true);
  });

  it("treats NUL bytes as binary", () => {
    expect(decode(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toBeNull();
  });
});

describe("dominantEol", () => {
  it("picks the most common line ending", () => {
    expect(dominantEol("a\nb\nc")).toBe("\n");
    expect(dominantEol("a\r\nb\r\nc\n")).toBe("\r\n");
    expect(dominantEol("a\rb\r")).toBe("\r");
    expect(dominantEol("no breaks")).toBe("\n");
  });
});

describe("countEols", () => {
  it("counts each kind of line break, a CR before LF being one CRLF", () => {
    expect(countEols("a\nb\n")).toEqual({ lf: 2, crlf: 0, cr: 0 });
    expect(countEols("a\r\nb\r\n")).toEqual({ lf: 0, crlf: 2, cr: 0 });
    expect(countEols("a\rb\r")).toEqual({ lf: 0, crlf: 0, cr: 2 });
    expect(countEols("a\r\nb\nc\rd")).toEqual({ lf: 1, crlf: 1, cr: 1 });
    expect(countEols("no breaks")).toEqual({ lf: 0, crlf: 0, cr: 0 });
    expect(countEols("")).toEqual({ lf: 0, crlf: 0, cr: 0 });
    expect(dominantEol({ lf: 1, crlf: 5, cr: 0 })).toBe("\r\n");
  });
});

describe("isAscii", () => {
  it("is true only when every byte is 7-bit", () => {
    expect(isAscii(Buffer.from("plain text\n"))).toBe(true);
    expect(isAscii(Buffer.from("café"))).toBe(false);
    expect(isAscii(Buffer.alloc(0))).toBe(true);
  });
});

describe("reading and writing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-"));

  it("reads text with metadata and refuses binary files", async () => {
    const p = join(dir, "a.txt");
    writeFileSync(p, "one\r\ntwo\r\n");
    const r = await readTextFile(p);
    expect(r.ok && r.file).toMatchObject({
      name: "a.txt",
      text: "one\r\ntwo\r\n",
      encoding: "utf8",
      eol: "\r\n",
      size: 10,
    });
    expect(r.ok && r.file).toMatchObject({ eolCounts: { lf: 0, crlf: 2, cr: 0 }, asciiOnly: true });
    // ASCII is reported for UTF-8 only: accents, or a byte-order mark, mean it isn't plain ASCII.
    writeFileSync(join(dir, "accent.txt"), "naïve\n");
    writeFileSync(join(dir, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]));
    writeFileSync(join(dir, "latin.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    for (const [name, encoding] of [
      ["accent.txt", "utf8"],
      ["bom.txt", "utf8-bom"],
      ["latin.txt", "latin1"],
    ]) {
      expect((await readTextFile(join(dir, name))) as unknown).toMatchObject({
        ok: true,
        file: { encoding, asciiOnly: false },
      });
    }

    const bin = join(dir, "b.bin");
    writeFileSync(bin, Buffer.from([1, 2, 0, 3]));
    expect(await readTextFile(bin)).toMatchObject({ ok: false, reason: "binary" });
    expect(await readTextFile(join(dir, "missing.txt"))).toMatchObject({
      ok: false,
      reason: "error",
    });
  });

  it("writes in the original encoding, switching Latin-1 to UTF-8 only when needed", async () => {
    const p = join(dir, "c.txt");
    const r1 = await writeTextFile({ path: p, text: "bom ✓\n", encoding: "utf8-bom" });
    expect(r1).toMatchObject({ ok: true, encoding: "utf8-bom" });
    expect(readFileSync(p).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));

    expect(await writeTextFile({ path: p, text: "café", encoding: "latin1" })).toMatchObject({
      encoding: "latin1",
    });
    expect(readFileSync(p)).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    expect(await writeTextFile({ path: p, text: "café ✓", encoding: "latin1" })).toMatchObject({
      encoding: "utf8",
    });
    expect(readFileSync(p, "utf8")).toBe("café ✓");
  });
  it("saves an unchanged file with its version token, and the next save with the new one", async () => {
    const p = join(dir, "unchanged.txt");
    writeFileSync(p, "one\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const saved = await writeTextFile({
      path: p,
      text: "two\n",
      encoding: "utf8",
      expected: read.file.version,
    });
    expect(saved).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("two\n");
    if (!saved.ok) throw new Error("save failed");
    expect(
      await writeTextFile({
        path: p,
        text: "three\n",
        encoding: "utf8",
        expected: saved.version,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("three\n");
  });

  it("refuses to overwrite a file changed on disk, leaving it untouched, until confirmed", async () => {
    const p = join(dir, "changed.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const expected = read.file.version;
    writeFileSync(p, "changed elsewhere, longer\n");
    expect(
      await writeTextFile({ path: p, text: "mine\n", encoding: "utf8", expected }),
    ).toMatchObject({ ok: false, conflict: true, name: "changed.txt" });
    expect(readFileSync(p, "utf8")).toBe("changed elsewhere, longer\n");
    // Overwrite is a separate confirmed request carrying the same expected version.
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected,
        overwriteConfirmed: true,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine\n");
  });

  it("creates a missing side, conflicts if a file appeared there, and ignores no-token saves", async () => {
    const created = join(dir, "created.txt");
    expect(
      await writeTextFile({ path: created, text: "new\n", encoding: "utf8", expected: null }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(created, "utf8")).toBe("new\n");

    const appeared = join(dir, "appeared.txt");
    writeFileSync(appeared, "appeared elsewhere\n");
    expect(
      await writeTextFile({ path: appeared, text: "mine\n", encoding: "utf8", expected: null }),
    ).toMatchObject({ ok: false, conflict: true, name: "appeared.txt" });
    expect(readFileSync(appeared, "utf8")).toBe("appeared elsewhere\n");

    // Save As sends no token, so writing to a chosen existing path is unaffected.
    expect(
      await writeTextFile({ path: appeared, text: "chosen\n", encoding: "utf8" }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(appeared, "utf8")).toBe("chosen\n");
  });

  it("conflicts when the file was deleted since it was opened", async () => {
    const p = join(dir, "deleted.txt");
    writeFileSync(p, "here\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    rmSync(p);
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: false, conflict: true, name: "deleted.txt" });
  });

  it("never pairs text with another version's token when the file is replaced mid-read", async () => {
    const sub = mkdtempSync(join(dir, "midread-"));
    const p = join(sub, "swap.txt");
    writeFileSync(p, "old\n");
    let swapped = false;
    const r = await readTextFile(p, {
      afterCapture: () => {
        if (swapped) return;
        swapped = true;
        // Atomic replace between capturing the bytes and checking them, as an outside
        // editor saving during Open or Reload would do.
        writeFileSync(join(sub, "incoming.txt"), "newer and longer\n");
        renameSync(join(sub, "incoming.txt"), p);
      },
    });
    if (!r.ok) throw new Error("read failed");
    // The retry returns the newer text with the newer token, not old text with a new token.
    expect(r.file.text).toBe("newer and longer\n");
    expect(r.file.size).toBe(statSync(p).size);
    expect(r.file.mtimeMs).toBe(statSync(p).mtimeMs);
  });

  it("refuses a read that keeps changing instead of arming Save with a mixed pair", async () => {
    const sub = mkdtempSync(join(dir, "unstable-"));
    const p = join(sub, "moving.txt");
    writeFileSync(p, "v0\n");
    let n = 0;
    const r = await readTextFile(p, {
      afterCapture: () => writeFileSync(p, `version ${++n}, longer each time\n`),
    });
    expect(r).toMatchObject({ ok: false, reason: "error" });
  });

  it("conflicts when the file changes after staging, preserving the outside edit", async () => {
    const sub = mkdtempSync(join(dir, "afterstage-"));
    const p = join(sub, "staged.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const result = await writeTextFile(
      {
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      },
      // Lands after the temp file is written and synced, before it is published.
      {
        afterStage: () => writeFileSync(p, "outside edit during staging, longer\n"),
      },
    );
    expect(result).toMatchObject({
      ok: false,
      conflict: true,
      name: "staged.txt",
    });
    expect(readFileSync(p, "utf8")).toBe("outside edit during staging, longer\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);
    // The explicit confirmation boundary still works after that conflict.
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
        overwriteConfirmed: true,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine\n");
  });

  it("conflicts when a missing side is created after staging, and publishes exclusively", async () => {
    const sub = mkdtempSync(join(dir, "appears-"));
    const p = join(sub, "created.txt");
    const result = await writeTextFile(
      { path: p, text: "mine\n", encoding: "utf8", expected: null },
      { afterStage: () => writeFileSync(p, "created elsewhere\n") },
    );
    expect(result).toMatchObject({
      ok: false,
      conflict: true,
      name: "created.txt",
    });
    expect(readFileSync(p, "utf8")).toBe("created elsewhere\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);

    // Even if creation lands after the final check, exclusive publish cannot overwrite it.
    const q = join(sub, "raced.txt");
    const published = await writeFileAtomic(q, "mine\n", 0o666, {
      exclusive: true,
      beforePublish: async () => {
        writeFileSync(q, "created at the boundary\n");
        return true;
      },
    });
    expect(published).toBeNull();
    expect(readFileSync(q, "utf8")).toBe("created at the boundary\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);
  });

  it("issues no token when another editor replaces the file immediately after publish", async () => {
    const sub = mkdtempSync(join(dir, "afterpublish-"));
    const p = join(sub, "raced.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const result = await writeTextFile(
      { path: p, text: "mine\n", encoding: "utf8", expected: read.file.version },
      {
        // The other editor publishes over Delta's file before Delta can issue the next
        // token, as a save landing in that window would.
        afterPublish: () => {
          writeFileSync(join(sub, "incoming.txt"), "other editor\n");
          renameSync(join(sub, "incoming.txt"), p);
        },
      },
    );
    // A conflict requiring Reload (or explicit Overwrite), never Delta's text paired
    // with the other editor's token.
    expect(result).toMatchObject({ ok: false, conflict: true, name: "raced.txt" });
    expect(readFileSync(p, "utf8")).toBe("other editor\n");
    // The next normal save, still carrying the pre-save token, conflicts too and
    // leaves the intervening edit untouched.
    expect(
      await writeTextFile({
        path: p,
        text: "mine again\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: false, conflict: true, name: "raced.txt" });
    expect(readFileSync(p, "utf8")).toBe("other editor\n");
    // The explicit Overwrite path still writes, and its token saves normally after.
    const overwritten = await writeTextFile({
      path: p,
      text: "mine\n",
      encoding: "utf8",
      expected: read.file.version,
      overwriteConfirmed: true,
    });
    expect(overwritten).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine\n");
    if (!overwritten.ok) throw new Error("overwrite failed");
    expect(
      await writeTextFile({
        path: p,
        text: "mine, saved again\n",
        encoding: "utf8",
        expected: overwritten.version,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine, saved again\n");
  });

  it("conflicts on a same-size replacement with a preserved mtime", async () => {
    const sub = mkdtempSync(join(dir, "preserved-"));
    const p = join(sub, "same.txt");
    writeFileSync(p, "aaaa\n");
    const when = new Date("2020-01-02T03:04:05.000Z");
    utimesSync(p, when, when);
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    // Replaced by a different file with the same size and the mtime restored, so size
    // and mtime alone cannot tell it apart from the version that was opened.
    writeFileSync(join(sub, "incoming.txt"), "bbbb\n");
    utimesSync(join(sub, "incoming.txt"), when, when);
    renameSync(join(sub, "incoming.txt"), p);
    expect(statSync(p).size).toBe(read.file.version.size);
    expect(statSync(p).mtimeMs).toBe(read.file.version.mtimeMs);
    expect(statSync(p).ino).not.toBe(read.file.version.ino);
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: false, conflict: true, name: "same.txt" });
    expect(readFileSync(p, "utf8")).toBe("bbbb\n");
  });

  it("conflicts on a same-length in-place edit that preserves identity, size, and mtime", async () => {
    const sub = mkdtempSync(join(dir, "inplace-"));
    const p = join(sub, "same.txt");
    const when = new Date("2020-01-02T03:04:05.000Z");
    writeFileSync(p, "aaaa\n");
    utimesSync(p, when, when);
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    // Edited in place, same length, mtime restored: identity, size, and mtime all still
    // match the token, so only the byte fingerprint can tell it apart.
    writeFileSync(p, "bbbb\n");
    utimesSync(p, when, when);
    expect(statSync(p).ino).toBe(read.file.version.ino);
    expect(statSync(p).size).toBe(read.file.version.size);
    expect(statSync(p).mtimeMs).toBe(read.file.version.mtimeMs);
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: false, conflict: true, name: "same.txt" });
    expect(readFileSync(p, "utf8")).toBe("bbbb\n");
    // With the opened bytes back in place, an unchanged save and a second save on the
    // new token both go through.
    writeFileSync(p, "aaaa\n");
    utimesSync(p, when, when);
    const saved = await writeTextFile({
      path: p,
      text: "mine\n",
      encoding: "utf8",
      expected: read.file.version,
    });
    expect(saved).toMatchObject({ ok: true });
    if (!saved.ok) throw new Error("save failed");
    expect(
      await writeTextFile({
        path: p,
        text: "mine again\n",
        encoding: "utf8",
        expected: saved.version,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine again\n");
  });

  it("conflicts when a same-length edit lands during staging with metadata preserved", async () => {
    const sub = mkdtempSync(join(dir, "staged-inplace-"));
    const p = join(sub, "staged.txt");
    const when = new Date("2020-01-02T03:04:05.000Z");
    writeFileSync(p, "aaaa\n");
    utimesSync(p, when, when);
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const result = await writeTextFile(
      { path: p, text: "mine\n", encoding: "utf8", expected: read.file.version },
      {
        afterStage: () => {
          writeFileSync(p, "bbbb\n");
          utimesSync(p, when, when);
        },
      },
    );
    expect(result).toMatchObject({ ok: false, conflict: true, name: "staged.txt" });
    expect(readFileSync(p, "utf8")).toBe("bbbb\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);
  });

  it("never pairs text with a stale fingerprint when bytes change mid-read", async () => {
    const sub = mkdtempSync(join(dir, "midread-"));
    const p = join(sub, "moving.txt");
    const when = new Date("2020-01-02T03:04:05.000Z");
    writeFileSync(p, "aaaa\n");
    utimesSync(p, when, when);
    let edited = false;
    const read = await readTextFile(p, {
      afterCapture: () => {
        if (edited) return;
        edited = true;
        writeFileSync(p, "bbbb\n");
        utimesSync(p, when, when);
      },
    });
    if (!read.ok) throw new Error("read failed");
    // The capture is retried, so the text and its token describe the same bytes and a
    // normal save with that token goes through.
    expect(read.file.text).toBe("bbbb\n");
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine\n");
  });

  it("never pairs text with a stale token when the path is replaced during byte verification", async () => {
    const sub = mkdtempSync(join(dir, "verify-swap-"));
    const p = join(sub, "swap.txt");
    writeFileSync(p, "old\n");
    let swapped = false;
    const read = await readTextFile(p, {
      // The replacement lands after the byte reread, while the opened handle still
      // points at the old file: only a final path check after the reread sees it.
      afterByteVerify: () => {
        if (swapped) return;
        swapped = true;
        writeFileSync(join(sub, "incoming.txt"), "newer and longer\n");
        renameSync(join(sub, "incoming.txt"), p);
      },
    });
    if (!read.ok) throw new Error("read failed");
    expect(read.file.text).toBe("newer and longer\n");
    expect(read.file.version.ino).toBe(statSync(p).ino);
    expect(
      await writeTextFile({
        path: p,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("mine\n");
  });

  it("conflicts when the path is replaced during save byte verification", async () => {
    const sub = mkdtempSync(join(dir, "verify-save-swap-"));
    const p = join(sub, "swap.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    let swapped = false;
    const result = await writeTextFile(
      { path: p, text: "mine\n", encoding: "utf8", expected: read.file.version },
      {
        afterByteVerify: () => {
          if (swapped) return;
          swapped = true;
          writeFileSync(join(sub, "incoming.txt"), "other editor\n");
          renameSync(join(sub, "incoming.txt"), p);
        },
      },
    );
    expect(result).toMatchObject({ ok: false, conflict: true, name: "swap.txt" });
    expect(readFileSync(p, "utf8")).toBe("other editor\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);
  });

  it("issues no token when a same-metadata edit lands after publish", async () => {
    const sub = mkdtempSync(join(dir, "publish-inplace-"));
    const p = join(sub, "raced.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    // A live fractional mtime cannot be restored exactly: a Date round-trip
    // truncates it to whole milliseconds and numeric seconds lose precision on
    // some filesystems, so the metadata check alone could explain the conflict
    // this test exists to attribute to the fingerprint. Pin the staged file to
    // a fixed whole-second time before its token is captured instead.
    const when = new Date("2020-01-02T03:04:05.000Z");
    let published: ReturnType<typeof statSync> | undefined;
    const result = await writeTextFile(
      { path: p, text: "aaaa\n", encoding: "utf8", expected: read.file.version },
      {
        afterStage: () => {
          const staged = readdirSync(sub).find((name) => name.includes("delta-tmp"));
          if (!staged) throw new Error("staged file not found");
          utimesSync(join(sub, staged), when, when);
        },
        // Same length, in place, mtime restored to the staged file's fixed
        // time: identity, size, and mtime all match the staged version, so
        // only the fingerprint check after publish can refuse the token.
        afterPublish: () => {
          published = statSync(p);
          writeFileSync(p, "bbbb\n");
          utimesSync(p, when, when);
        },
      },
    );
    if (!published) throw new Error("afterPublish did not run");
    expect(published.mtimeMs).toBe(when.getTime());
    // The exact metadata the token compares survived the edit, so the refusal
    // below can only come from the fingerprint.
    const raced = statSync(p);
    expect(raced.dev).toBe(published.dev);
    expect(raced.ino).toBe(published.ino);
    expect(raced.size).toBe(published.size);
    expect(raced.mtimeMs).toBe(published.mtimeMs);
    expect(result).toMatchObject({ ok: false, conflict: true, name: "raced.txt" });
    expect(readFileSync(p, "utf8")).toBe("bbbb\n");
    // No token was issued for the intervening bytes: the pre-save token still
    // conflicts and leaves them untouched.
    expect(
      await writeTextFile({
        path: p,
        text: "mine again\n",
        encoding: "utf8",
        expected: read.file.version,
      }),
    ).toMatchObject({ ok: false, conflict: true, name: "raced.txt" });
    expect(readFileSync(p, "utf8")).toBe("bbbb\n");
  });

  it("issues no token when a linked file is replaced immediately after an in-place save", async () => {
    const sub = mkdtempSync(join(dir, "linkrace-"));
    const target = join(sub, "target.txt");
    const link = join(sub, "link.txt");
    writeFileSync(target, "opened, longer\n");
    symlinkSync(target, link);
    const read = await readTextFile(link);
    if (!read.ok) throw new Error("read failed");
    const result = await writeTextFile(
      { path: link, text: "mine\n", encoding: "utf8", expected: read.file.version },
      {
        afterPublish: () => {
          writeFileSync(join(sub, "incoming.txt"), "other editor\n");
          renameSync(join(sub, "incoming.txt"), target);
        },
      },
    );
    expect(result).toMatchObject({ ok: false, conflict: true, name: "link.txt" });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("other editor\n");
    // Explicit Overwrite still writes through the link, truncating to the shorter text.
    expect(
      await writeTextFile({
        path: link,
        text: "mine\n",
        encoding: "utf8",
        expected: read.file.version,
        overwriteConfirmed: true,
      }),
    ).toMatchObject({ ok: true });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("mine\n");
  });
});
