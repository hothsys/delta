import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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
      expected: { mtimeMs: read.file.mtimeMs, size: read.file.size },
    });
    expect(saved).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("two\n");
    if (!saved.ok) throw new Error("save failed");
    expect(
      await writeTextFile({
        path: p,
        text: "three\n",
        encoding: "utf8",
        expected: { mtimeMs: saved.mtimeMs, size: saved.size },
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(p, "utf8")).toBe("three\n");
  });

  it("refuses to overwrite a file changed on disk, leaving it untouched, until confirmed", async () => {
    const p = join(dir, "changed.txt");
    writeFileSync(p, "opened\n");
    const read = await readTextFile(p);
    if (!read.ok) throw new Error("read failed");
    const expected = { mtimeMs: read.file.mtimeMs, size: read.file.size };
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
        expected: { mtimeMs: read.file.mtimeMs, size: read.file.size },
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
        expected: { mtimeMs: read.file.mtimeMs, size: read.file.size },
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
        expected: { mtimeMs: read.file.mtimeMs, size: read.file.size },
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
    expect(published).toBe(false);
    expect(readFileSync(q, "utf8")).toBe("created at the boundary\n");
    expect(readdirSync(sub).filter((name) => name.includes("delta-tmp"))).toEqual([]);
  });
});
