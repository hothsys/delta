import { link, lstat, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  EolCounts,
  LineEnding,
  ReadResult,
  SaveRequest,
  SaveResult,
  TextEncoding,
} from "../shared/api";
import { log } from "./log";

/** A NUL byte in the first this-many bytes (outside UTF-16) marks a file as binary. */
export const BINARY_SNIFF_BYTES = 8000;

export async function readTextFile(
  path: string,
  // Test seam: runs after the bytes are captured, before stability is checked.
  hooks: { afterCapture?: () => Promise<void> | void } = {},
): Promise<ReadResult> {
  const t0 = performance.now();
  try {
    // Bytes and metadata come from the same opened file, and the capture is retried if the
    // file (or the path, by atomic replace) changed during it, so the version token handed
    // to Save always describes the text actually returned, never a mix of two versions.
    for (let attempt = 0; attempt < 3; attempt++) {
      const handle = await open(path, "r");
      try {
        const before = await handle.stat();
        const buf = await handle.readFile();
        await hooks.afterCapture?.();
        const info = await handle.stat();
        const atPath = await stat(path).catch(() => null);
        const stable =
          buf.length === info.size &&
          before.dev === info.dev &&
          before.ino === info.ino &&
          before.size === info.size &&
          before.mtimeMs === info.mtimeMs &&
          before.ctimeMs === info.ctimeMs &&
          atPath !== null &&
          atPath.dev === info.dev &&
          atPath.ino === info.ino &&
          atPath.size === info.size &&
          atPath.mtimeMs === info.mtimeMs;
        if (!stable) continue;
        const decoded = decode(buf);
        if (!decoded) {
          log.info("files", "Not a text file", { path, bytes: info.size });
          return {
            ok: false,
            path,
            reason: "binary",
            message: binaryMessage(path),
          };
        }
        log.debug("files", "Read", {
          path,
          bytes: info.size,
          encoding: decoded.encoding,
          ms: Math.round(performance.now() - t0),
        });
        const eolCounts = countEols(decoded.text);
        return {
          ok: true,
          file: {
            path,
            name: basename(path),
            text: decoded.text,
            encoding: decoded.encoding,
            eol: dominantEol(eolCounts),
            eolCounts,
            asciiOnly: decoded.encoding === "utf8" && isAscii(buf),
            size: info.size,
            mtimeMs: info.mtimeMs,
          },
        };
      } finally {
        await handle.close();
      }
    }
    const message = `${basename(path)} changed while it was being read. Try opening it again.`;
    log.warn("files", "Could not read", { path, error: message });
    return { ok: false, path, reason: "error", message };
  } catch (err) {
    log.warn("files", "Could not read", { path, error: errorMessage(err) });
    return { ok: false, path, reason: "error", message: errorMessage(err) };
  }
}

export async function writeTextFile(
  req: SaveRequest,
  // Test seam: runs after the new content is staged, before the final version check.
  hooks: { afterStage?: () => Promise<void> | void } = {},
): Promise<SaveResult> {
  const t0 = performance.now();
  try {
    // Checked here, at the point of writing, so a change the watch poll has not noticed
    // yet is still caught. A conflict leaves the file on disk untouched.
    const guarded = !req.overwriteConfirmed && req.expected !== undefined;
    if (guarded) {
      const conflict = await saveConflict(req);
      if (conflict) {
        log.info("files", "Save conflict: file changed on disk", {
          path: req.path,
        });
        return conflict;
      }
    }
    // Latin-1 cannot represent characters typed beyond U+00FF; fall back to UTF-8 rather than lose them.
    const encoding: TextEncoding =
      req.encoding === "latin1" && /[\u0100-\uffff]/.test(req.text) ? "utf8" : req.encoding;
    // The version is checked again at the final replacement boundary, after staging, so an
    // outside edit made while the temp file was written and synced is a conflict, not a
    // silent overwrite. A missing side publishes exclusively, so a file created in the
    // meantime cannot be overwritten either. For a pre-existing file this is a recheck
    // immediately before rename, not an atomic compare-and-swap: no portable OS primitive
    // offers that for replacing an existing path.
    const published = await writeFileAtomic(req.path, encode(req.text, encoding), 0o666, {
      exclusive: guarded && req.expected === null,
      beforePublish: guarded ? async () => (await saveConflict(req)) === null : undefined,
      afterStage: hooks.afterStage,
    });
    if (!published) {
      log.info("files", "Save conflict: file changed on disk", {
        path: req.path,
      });
      return conflictResult(req.path);
    }
    const info = await stat(req.path);
    log.info("files", "Saved", {
      path: req.path,
      bytes: info.size,
      encoding,
      converted: encoding !== req.encoding ? `${req.encoding} to ${encoding}` : undefined,
      ms: Math.round(performance.now() - t0),
    });
    return {
      ok: true,
      path: req.path,
      name: basename(req.path),
      mtimeMs: info.mtimeMs,
      size: info.size,
      encoding,
    };
  } catch (err) {
    log.error("files", "Could not save", {
      path: req.path,
      error: errorMessage(err),
    });
    return { ok: false, message: errorMessage(err) };
  }
}

/** The conflict result when the file on disk is not the version the save expected, else null. */
async function saveConflict(req: SaveRequest): Promise<SaveResult | null> {
  const info = await stat(req.path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const expected = req.expected;
  const matches =
    expected === null
      ? info === null
      : info !== null && info.mtimeMs === expected?.mtimeMs && info.size === expected?.size;
  if (matches) return null;
  return conflictResult(req.path);
}

function conflictResult(path: string): SaveResult {
  const name = basename(path);
  return {
    ok: false,
    conflict: true,
    path,
    name,
    message: `${name} changed on disk since it was opened or last saved.`,
  };
}

/**
 * Writes a file so that a crash, power cut or full disk mid-write can't destroy the original:
 * the new content goes to a temporary file beside it, which then replaces it in one step,
 * keeping its permissions. A file that is a symbolic link or has other hard links is written
 * in place instead, so the link survives.
 */
export async function writeFileAtomic(
  path: string,
  data: Buffer | string,
  mode = 0o666,
  options: {
    /** Publish only if `path` still does not exist (atomic, via link); false if it appeared. */
    exclusive?: boolean;
    /** Last check before publishing; returning false aborts, cleans up, and returns false. */
    beforePublish?: () => Promise<boolean>;
    /** Test seam: runs after staging and syncing, before `beforePublish`. */
    afterStage?: () => Promise<void> | void;
  } = {},
): Promise<boolean> {
  const existing = await lstat(path).catch(() => null);
  if (existing && (existing.isSymbolicLink() || existing.nlink > 1)) {
    await options.afterStage?.();
    if (options.beforePublish && !(await options.beforePublish())) return false;
    try {
      // A missing side behind a link is created exclusively, so an intervening creation
      // of the target is reported instead of overwritten.
      await writeFile(path, data, options.exclusive ? { flag: "wx" } : undefined);
    } catch (err) {
      if (options.exclusive && (err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
    return true;
  }
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.delta-tmp`);
  try {
    await writeFile(tmp, data, { mode: existing ? existing.mode & 0o7777 : mode });
    const handle = await open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await options.afterStage?.();
    if (options.beforePublish && !(await options.beforePublish())) {
      await rm(tmp, { force: true });
      return false;
    }
    if (options.exclusive) {
      try {
        await link(tmp, path);
      } catch (err) {
        await rm(tmp, { force: true });
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
      await rm(tmp, { force: true });
    } else {
      await rename(tmp, path);
    }
    return true;
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export const binaryMessage = (path: string) =>
  `${basename(path)} is a binary file. Delta compares text files only.`;

/**
 * Whether bytes look like a binary file: a NUL byte near the start, unless a UTF-16 byte-order
 * mark says the NULs are part of text. Shared by file opening and folder scans so both agree.
 */
export function looksBinary(buf: Buffer): boolean {
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return false;
  return buf.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** Decodes file bytes, or returns null for binary content. Exported for tests. */
export function decode(buf: Buffer): { text: string; encoding: TextEncoding } | null {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString("utf8"), encoding: "utf8-bom" };
  }
  // An odd number of bytes isn't valid UTF-16, and saving would drop the last one: refuse it.
  const utf16 = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
  if (utf16 && buf.length % 2 === 1) return null;
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf16le"), encoding: "utf16le" };
  }
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: swapBytes(buf.subarray(2)).toString("utf16le"), encoding: "utf16be" };
  }
  if (looksBinary(buf)) return null;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf8" };
  } catch {
    // Not valid UTF-8: Latin-1 maps every byte to a character, so the bytes round-trip unchanged.
    return { text: buf.toString("latin1"), encoding: "latin1" };
  }
}

/** Inverse of `decode`. Exported for tests. */
export function encode(text: string, encoding: TextEncoding): Buffer {
  switch (encoding) {
    case "utf8-bom":
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    case "utf16le":
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    case "utf16be":
      return Buffer.concat([Buffer.from([0xfe, 0xff]), swapBytes(Buffer.from(text, "utf16le"))]);
    case "latin1":
      return Buffer.from(text, "latin1");
    default:
      return Buffer.from(text, "utf8");
  }
}

/** Counts each kind of line break in `text` (a CR followed by LF is one CRLF). Exported for tests. */
export function countEols(text: string): EolCounts {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) lf++;
    else if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else cr++;
    }
  }
  return { lf, crlf, cr };
}

/** The most frequent line ending (of `text`, or of counts already taken); `\n` when there are none. Exported for tests. */
export function dominantEol(text: string | EolCounts): LineEnding {
  const { lf, crlf, cr } = typeof text === "string" ? countEols(text) : text;
  if (crlf > lf && crlf >= cr) return "\r\n";
  if (cr > lf && cr > crlf) return "\r";
  return "\n";
}

/** Every byte is 7-bit. Exported for tests. */
export function isAscii(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) if (buf[i] > 0x7f) return false;
  return true;
}

function swapBytes(buf: Buffer): Buffer {
  const out = Buffer.from(buf);
  for (let i = 0; i + 1 < out.length; i += 2) {
    const t = out[i];
    out[i] = out[i + 1];
    out[i + 1] = t;
  }
  return out;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
