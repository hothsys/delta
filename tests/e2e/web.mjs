// End-to-end checks of the browser version: the real server (dist/app/server) driven through a
// real Chromium page. Electron provides the browser, so there's no extra dependency.
//
//   npm run test:e2e        (builds first)
//
// Everything runs against temporary files and a temporary settings folder, on a spare port.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const { app, BrowserWindow } = electron;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = join(ROOT, "dist/app/server/index.js");
const PORT = 5990 + Math.floor(Math.random() * 9);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Fixtures ----------------------------------------------------------------------------

const T = mkdtempSync(join(tmpdir(), "delta-e2e-"));
const DATA = join(T, "settings");
const LOGS = join(T, "logs");
const logText = () =>
  existsSync(join(LOGS, "web.log")) ? readFileSync(join(LOGS, "web.log"), "utf8") : "";
const F = join(T, "files");
mkdirSync(F);
writeFileSync(join(F, "left.txt"), "alpha\nbravo\ncharlie\ndelta\necho\n");
writeFileSync(join(F, "right.txt"), "alpha\nBRAVO\ncharlie\necho\nfoxtrot\n");
// Latin-1 with CRLF line endings: saving must keep both.
writeFileSync(join(F, "latin1.txt"), Buffer.from("caf\xe9\r\nna\xefve\r\n", "latin1"));
writeFileSync(join(F, "other.txt"), "cafe\r\nnaive\r\n");
// The same text with different file conventions: UTF-8 and LF against UTF-8 with a BOM and CRLF.
writeFileSync(join(F, "plain.txt"), "one\ntwo\nthree\n");
writeFileSync(join(F, "bom-crlf.txt"), Buffer.from("\ufeffone\r\ntwo\r\nthree\r\n", "utf8"));

const L = join(T, "L");
const R = join(T, "R");
for (const d of [L, R, join(L, "sub"), join(R, "sub"), join(R, "right-only")])
  mkdirSync(d, { recursive: true });
writeFileSync(join(L, "same.txt"), "same\n");
writeFileSync(join(R, "same.txt"), "same\n");
writeFileSync(join(L, "diff.txt"), "left version\n");
writeFileSync(join(R, "diff.txt"), "right version, longer\n");
writeFileSync(join(L, "left-only.txt"), "only on the left\n");
writeFileSync(join(R, "right-only", "x.txt"), "x\n");
writeFileSync(join(L, "sub", "nested.txt"), "one\n");
writeFileSync(join(R, "sub", "nested.txt"), "two\n");
writeFileSync(join(R, "sub", "right-extra.txt"), "only on the right\n");
mkdirSync(join(R, "sub", ".git"));
writeFileSync(join(R, "sub", ".git", "HEAD"), "destination history\n");
writeFileSync(join(L, "sub", ".DS_Store"), "source metadata\n");
// Same size and modified time, different content: only a contents comparison can tell.
writeFileSync(join(L, "tricky.txt"), "aaaa\n");
writeFileSync(join(R, "tricky.txt"), "bbbb\n");
const stamp = new Date("2026-01-02T03:04:05Z");
utimesSync(join(L, "tricky.txt"), stamp, stamp);
utimesSync(join(R, "tricky.txt"), stamp, stamp);
// Prettify: a minified JSON file against a formatted copy with one change, and an invalid one.
const PADDING = "x".repeat(2100); // a line this long makes Delta suggest Prettify
writeFileSync(
  join(F, "min.json"),
  JSON.stringify({
    name: "delta",
    version: "1.0.0",
    padding: PADDING,
    scripts: { dev: "electron-vite dev", test: "vitest run" },
  }),
);
writeFileSync(
  join(F, "pretty.json"),
  `${JSON.stringify(
    {
      name: "delta",
      version: "1.1.0",
      padding: PADDING,
      scripts: { dev: "electron-vite dev", test: "vitest run" },
    },
    null,
    4,
  )}\n`,
);
writeFileSync(join(F, "broken.json"), '{"name":"delta","version":}');
// A folder that disappears later, for the missing-path badge on the start screen.
const GONE = join(T, "gone");
mkdirSync(GONE);
writeFileSync(join(GONE, "a.txt"), "a\n");

// ---- Results -----------------------------------------------------------------------------

let failures = 0;
let passes = 0;
// Rolling buffer of the renderer console, printed when a check fails: silent flakes
// are the ones that eat the most time (delta#91).
const consoleLines = [];
const evidenceDir = process.env.DELTA_E2E_EVIDENCE_DIR;
let currentSection = "startup";
let lastCheck = null;
let firstFailure;
const check = (name, ok, detail = "") => {
  ok ? passes++ : failures++;
  if (!ok) retainFailureEvidence(name);
  lastCheck = { name, passed: !!ok };
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${!ok && detail ? `  (${detail})` : ""}`);
  if (!ok && consoleLines.length) {
    console.log("    renderer console, most recent lines:");
    for (const l of consoleLines.slice(-15)) console.log(`    ${l}`);
  }
};
const section = (name) => {
  currentSection = name;
  console.log(`\n${name}`);
};

// ---- Server ------------------------------------------------------------------------------

// The server runs on Electron's own Node (ELECTRON_RUN_AS_NODE), so no separate Node is needed.
const env = { ...process.env, DELTA_NO_BROWSER: "1", ELECTRON_RUN_AS_NODE: "1" };
const server = spawn(
  process.execPath,
  [SERVER, "--port", String(PORT), "--data-dir", DATA, "--log-dir", LOGS],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
server.stderr.on("data", (d) => appendFileSync(join(T, "server.log"), d));
// Resolves on "close", after the stdio pipes drain, so no stderr append can recreate
// server.log once this settles. Tracked from spawn: by cleanup time the event may
// already have fired, and a listener attached then would wait forever.
const serverClosed = new Promise((resolve) => server.once("close", resolve));

/**
 * Stops the server and waits until it is really gone. kill() only sends the signal:
 * removing the temp folder straight after raced a server still writing its log and
 * settings there, and the resulting ENOTEMPTY left Electron hanging (#234).
 */
async function stopServer() {
  if (server.exitCode !== null || server.signalCode !== null) return serverClosed;
  server.kill();
  const stopped = await Promise.race([
    serverClosed.then(() => true),
    sleep(5000).then(() => false),
  ]);
  if (!stopped) {
    server.kill("SIGKILL");
    await Promise.race([serverClosed, sleep(5000)]);
  }
}

/** Launches Delta again with paths, as a user would; the running server takes them. Returns the URL. */
function launch(...paths) {
  const r = spawnSync(
    process.execPath,
    [SERVER, "--port", String(PORT), "--data-dir", DATA, "--log-dir", LOGS, ...paths],
    { env, encoding: "utf8", timeout: 15000 },
  );
  const url = /(http:\/\/\S+launch=[0-9a-f]+)/.exec(r.stdout)?.[1];
  if (!url) throw new Error(`no launch URL from: ${r.stdout} ${r.stderr}`);
  return { url, output: r.stdout };
}

// ---- Page helpers ------------------------------------------------------------------------

let win;
let firstUrl = "";
const errors = [];
let unloadPrompts = 0;
const js = (s) => win.webContents.executeJavaScript(s);
async function waitFor(expr, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await js(expr).catch(() => false)) return true;
    await sleep(50);
  }
  return false;
}
/** Fails at a named prerequisite. Deliberate probes still use waitFor's boolean result. */
async function requireReady(checkpoint, expr, ms = 8000) {
  let last = "condition not met";
  const started = Date.now();
  while (Date.now() - started < ms) {
    try {
      if (await js(expr)) return;
      last = "condition not met";
    } catch {
      last = "renderer evaluation failed";
    }
    await sleep(50);
  }
  retainFailureEvidence(checkpoint, { timeoutMs: ms, lastObservation: last });
  throw new Error(`${checkpoint}: timed out after ${ms} ms (last observation: ${last})`);
}
/** Wait for fixture observations; failure output contains only fixed condition labels. */
async function requireObserved(checkpoint, missingConditions, ms = 8000) {
  const deadline = Date.now() + ms;
  let missing = ["observation unavailable"];
  while (Date.now() < deadline) {
    try {
      missing = await missingConditions();
      if (missing.length === 0) return;
    } catch {
      missing = ["observation unavailable"];
    }
    await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
  }
  const lastObservation = `missing: ${missing.join(", ")}`;
  retainFailureEvidence(checkpoint, { timeoutMs: ms, lastObservation });
  throw new Error(`${checkpoint}: timed out after ${ms} ms (${lastObservation})`);
}

/** Polls a file on disk until its contents satisfy pred: saves land asynchronously. */
async function waitForFile(path, pred, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (pred(readFileSync(path, "utf8"))) return true;
    } catch {
      // not written yet
    }
    await sleep(50);
  }
  return false;
}
// Electron's sendInputEvent never reaches the page under xvfb (no window manager, no focus),
// so on Linux the keys go through the DevTools protocol instead.
const CDP_KEYS = {
  Return: ["Enter", 13],
  Backspace: ["Backspace", 8],
  End: ["End", 35],
  F5: ["F5", 116],
  F7: ["F7", 118],
};
async function cdpKey(keyCode, modifiers) {
  const dbg = win.webContents.debugger;
  if (!dbg.isAttached()) dbg.attach("1.3");
  const [name, vk] = CDP_KEYS[keyCode] ?? [keyCode, keyCode.toUpperCase().charCodeAt(0)];
  const bits =
    (modifiers.includes("alt") ? 1 : 0) |
    (modifiers.includes("control") ? 2 : 0) |
    (modifiers.includes("meta") ? 4 : 0) |
    (modifiers.includes("shift") ? 8 : 0);
  const printable = keyCode.length === 1 && !(bits & 6);
  const base = { key: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: bits };
  await dbg.sendCommand("Input.dispatchKeyEvent", {
    ...base,
    type: printable ? "keyDown" : "rawKeyDown",
    ...(printable ? { text: keyCode } : {}),
  });
  await dbg.sendCommand("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}
async function key(keyCode, modifiers = []) {
  if (process.platform === "linux") {
    await cdpKey(keyCode, modifiers);
    await sleep(60);
    return;
  }
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  if (keyCode.length === 1 && !modifiers.includes("meta") && !modifiers.includes("control"))
    win.webContents.sendInputEvent({ type: "char", keyCode, modifiers });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await sleep(60);
}
/** Runs a menu command by clicking the app's own menu bar, which sends the same command as the shortcut. */
async function menu(title, item) {
  await clickText(".menubar-title", title);
  await requireReady("Menu panel opens", `!!document.querySelector('.menubar-panel')`);
  await clickText(".menubar-panel [role=menuitem]", item);
  await sleep(60);
}
const type = async (text) => {
  for (const ch of text) await key(ch);
};
/** A real click at the centre of an element (or `dx` pixels from its left edge). */
/** Installs a one-time record of every keydown the page sees (delta#135). */
async function ensureKeyRecorder() {
  await js(
    `if (!window.__e2eKeysRec) { window.__e2eKeysRec = true; window.__e2eKeys = []; window.addEventListener('keydown', (e) => window.__e2eKeys.push(e.key), true); }`,
  );
}
/** Sends F7 until the page both saw the key and reached stateExpr (delta#135).
 * On a cold first CI pass the very first CDP keystroke can vanish before it
 * reaches the page; the witness separates that harness loss from an app-side
 * swallow. Resend only when the page never saw the key: once a navigation
 * lands its state persists, so re-sending after a real landing would move on
 * to the next difference. */
async function f7Until(stateExpr, tries = 3) {
  await ensureKeyRecorder();
  for (let i = 0; i < tries; i++) {
    const before = await js(`window.__e2eKeys.length`);
    await key("F7");
    const arrived = await waitFor(`window.__e2eKeys.length > ${before}`, 2000);
    if (await waitFor(stateExpr, 4000)) return true;
    if (arrived) break;
  }
  return false;
}
const f7Witness = () =>
  js(`window.__e2eKeys ? window.__e2eKeys.filter((k) => k === 'F7').length : -1`);
async function clickEl(
  selector,
  { dx, index = 0, count = 1, cdp = false, traceFirstDiffClick = false } = {},
) {
  const p = await js(
    `(() => {
      const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      const point = { x: Math.round(${dx === undefined ? "r.left + r.width / 2" : `r.left + ${dx}`}), y: Math.round(r.top + r.height / 2) };
      if (${traceFirstDiffClick}) {
        const trace = window.__firstDiffClickTrace;
        trace.before = {
          point,
          bounds: {left: r.left, top: r.top, width: r.width, height: r.height},
          intended: trace.describe(el),
          hit: trace.describe(document.elementFromPoint(point.x, point.y)),
          active: trace.describe(document.activeElement),
          focused: document.hasFocus(),
          visibility: document.visibilityState,
        };
      }
      return point;
    })()`,
  );
  if (!p) throw new Error(`nothing matches ${selector}`);
  if (cdp) {
    const dbg = win.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach("1.3");
    await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
    for (let i = 1; i <= count; i++) {
      const event = { ...p, button: "left", clickCount: i };
      await dbg.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...event,
        buttons: 1,
      });
      await dbg.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...event,
        buttons: 0,
      });
    }
    return;
  }
  win.webContents.sendInputEvent({ type: "mouseMove", ...p });
  for (let i = 1; i <= count; i++) {
    win.webContents.sendInputEvent({ type: "mouseDown", ...p, button: "left", clickCount: i });
    win.webContents.sendInputEvent({ type: "mouseUp", ...p, button: "left", clickCount: i });
  }
  await sleep(150);
}
const clickText = (selector, text) =>
  js(
    `(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.innerText.trim().startsWith(${JSON.stringify(text)})); if (!el) throw new Error('no ' + ${JSON.stringify(`${selector} "${text}"`)}); el.click(); return true; })()`,
  );
/** Sets an input's value the way React notices. */
const fill = (selector, value) =>
  js(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.focus(); return true; })()`,
  );
const paneLines = (side) =>
  js(
    `[...document.querySelectorAll('.pane-${side} .row')].map((r) => r.querySelector('.txt')?.innerText ?? '').filter(Boolean)`,
  );
const stats = () => js(`document.querySelector('.stats')?.innerText.replace(/\\s+/g, ' ').trim()`);
const diffCount = () => js(`document.querySelector('.diff-count')?.innerText.trim()`);
const fileStatus = (side) =>
  js(`document.querySelector('.file-status-${side}')?.innerText.replace(/\\s+/g, ' ').trim()`);
async function open(url) {
  await win.loadURL(url);
  await requireReady("Page menu bar loads", `!!document.querySelector('.menubar')`);
  // Under xvfb there is no window manager to focus the window, so do it here.
  if (process.platform === "linux") {
    win.show();
    win.focus();
    win.webContents.focus();
  }
  await js(
    `window.__keys = []; addEventListener('keydown', (e) => window.__keys.push([e.key, e.ctrlKey, e.metaKey].join('|')), true)`,
  );
  await sleep(500);
}
/** Picks a file in the in-app file browser: go to its folder, then double-click it. */
async function pickFile(path) {
  if (!(await waitFor(`!!document.querySelector('.file-browser')`))) {
    const seen = await js("JSON.stringify(window.__keys)");
    throw new Error(`the file browser did not open (keys seen: ${seen})`);
  }
  await fill(".fb-path", dirname(path));
  // Enter goes to the field as a page event: no key has to cross the OS to reach the window.
  await js(
    `document.querySelector('.fb-path').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`,
  );
  const name = path.split("/").pop();
  await requireReady(
    "Requested fixture appears in the file browser",
    `[...document.querySelectorAll('.fb-row .fb-name')].some((n) => n.innerText === ${JSON.stringify(name)})`,
  );
  await js(
    `[...document.querySelectorAll('.fb-row')].find((r) => r.querySelector('.fb-name').innerText === ${JSON.stringify(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`,
  );
  await sleep(300);
}
const rowStatus = (name) =>
  js(
    `(() => { const r = [...document.querySelectorAll('.frow')].find((r) => r.querySelector('.fcell:not(.missing)')?.innerText.includes(${JSON.stringify(name)})); return r ? [...r.classList].find((c) => c.startsWith('st-'))?.slice(3) : null; })()`,
  );

// ---- Scenarios ---------------------------------------------------------------------------

async function run() {
  const findKey = `[window, new KeyboardEvent('keydown', {
    key: 'f', bubbles: true, cancelable: true,
    metaKey: /Mac/i.test(navigator.platform), ctrlKey: !/Mac/i.test(navigator.platform),
  })]`;
  section("Start screen");
  await open(firstUrl);
  check(
    "Find falls through without a file comparison",
    await js(
      `(() => { const [target, event] = ${findKey}; return target.dispatchEvent(event); })()`,
    ),
  );
  check(
    "loads with the menu bar and both choices",
    await js(
      `!!document.querySelector('.start') && document.querySelectorAll('.start-choice').length === 2 && [...document.querySelectorAll('.menubar-title')].map((b) => b.innerText).join() === 'File,Edit,View,Help'`,
    ),
  );

  section("Comparing files through the in-app file browser");
  await menu("File", "Compare Files");
  await pickFile(join(F, "left.txt"));
  await pickFile(join(F, "right.txt"));
  check(
    "both files open side by side",
    await waitFor(
      `!!document.querySelector('.diff-view') && document.querySelectorAll('.diff-view .pane-title').length === 2`,
    ),
  );
  check(
    "the headers show full paths",
    await js(
      `[...document.querySelectorAll('.pane-title')].map((t) => t.title).join('|') === ${JSON.stringify(`${join(F, "left.txt")}|${join(F, "right.txt")}`)}`,
    ),
  );
  const s1 = await stats();
  // Where the Find group sits while the count is a plain total ("3"): it must
  // not move when the count gains a position ("1 of 3").
  const findLeftBeforePosition = await js(
    `document.querySelector('.find-nav').getBoundingClientRect().left`,
  );
  check(
    "differences are counted",
    (await diffCount()) === "3" &&
      s1?.startsWith("1 modified") &&
      s1.includes("1 modified") &&
      s1.includes("1 inserted") &&
      s1.includes("1 deleted"),
    s1,
  );
  const clickDiffRow = async (side, line, traceFirstDiffClick = false) => {
    await js(`window.__lastDiffClick = null;
      if (${traceFirstDiffClick}) {
        window.__firstDiffClickTrace = {
          before: null,
          pointerdown: null,
          describe(el) {
            if (!el) return null;
            const row = el.closest?.('.pane .row');
            const pane = el.closest?.('.pane');
            const line = row?.querySelector('.ln')?.textContent?.trim();
            return {
              tag: el.tagName ?? null,
              pane: pane?.classList.contains('pane-a') ? 'a' : pane?.classList.contains('pane-b') ? 'b' : null,
              line: /^\\d+$/.test(line ?? '') ? Number(line) : null,
            };
          },
        };
      }
      document.addEventListener('pointerdown', (e) => {
        const row = e.target.closest('.pane .row');
        const pane = row?.closest('.pane');
        if (pane) window.__lastDiffClick = (pane.classList.contains('pane-a') ? 'a:' : 'b:') + row.querySelector('.ln')?.textContent;
        if (${traceFirstDiffClick}) {
          const trace = window.__firstDiffClickTrace;
          trace.pointerdown = {
            target: trace.describe(e.target),
            active: trace.describe(document.activeElement),
            x: e.clientX,
            y: e.clientY,
            trusted: e.isTrusted,
          };
        }
      }, {capture: true, once: true});`);
    await clickEl(`.pane-${side} .row`, {
      dx: 120,
      index: line - 1,
      cdp: process.platform === "linux",
      traceFirstDiffClick,
    });
    return waitFor(`window.__lastDiffClick === ${JSON.stringify(`${side}:${line}`)}`);
  };
  const landedOutline = `document.querySelectorAll('.diff-landed').length === 2 && document.querySelector('.diff-count')?.innerText === '1 of 3'`;
  // Clicking into a pane dismisses the outline but keeps the counted position:
  // "1 of 3" must not collapse back to "3" just because the pane took focus.
  const clearedOutline = `document.querySelectorAll('.diff-landed').length === 0 && document.querySelector('.diff-count')?.innerText === '1 of 3'`;
  // This browser-side observer marks the input pipeline, not DOM delivery.
  // Scope it to the first Linux CDP click and its existing witness window.
  let mouseDownObserved = process.platform === "linux" ? 0 : null;
  const observeInput = (_event, input) => {
    if (input.type === "mouseDown") mouseDownObserved++;
  };
  let firstLeftClick;
  if (mouseDownObserved !== null) win.webContents.on("input-event", observeInput);
  try {
    firstLeftClick = await clickDiffRow("a", 1, true);
  } finally {
    if (mouseDownObserved !== null) win.webContents.removeListener("input-event", observeInput);
  }
  // Print only on failure, and only event/geometry data (not file text or paths).
  const firstLeftClickDetail = firstLeftClick
    ? ""
    : await js(`(() => {
      const trace = window.__firstDiffClickTrace;
      const witness = /^[ab]:\\d+$/.test(window.__lastDiffClick ?? '') ? window.__lastDiffClick : null;
      return JSON.stringify({before: trace?.before, mouseDownObserved: ${mouseDownObserved}, pointerdown: trace?.pointerdown, witness});
    })()`);
  check("the click sets up the left pane", firstLeftClick, firstLeftClickDetail);
  check(
    "F7 goes to the first difference",
    await f7Until(`document.querySelector('.detail-b .detail-ln')?.innerText === '2'`),
    (await js(`document.querySelector('.detail-b .detail-ln')?.innerText`)) +
      " (F7 keydowns seen: " +
      (await f7Witness()) +
      ")",
  );
  // The line number shown in the strip, from whichever side has a line on that row.
  const detailLine = () =>
    js(
      `document.querySelector('.detail-b .detail-ln')?.innerText || document.querySelector('.detail-a .detail-ln')?.innerText`,
    );
  await clickEl('[aria-label="Next difference"]');
  await waitFor(
    `(document.querySelector('.detail-b .detail-ln')?.innerText || document.querySelector('.detail-a .detail-ln')?.innerText) !== '2'`,
  );
  const afterNext = await detailLine();
  check(
    "the toolbar ↓ arrow goes to the next difference",
    afterNext !== "2" && Number(afterNext) > 2,
    afterNext,
  );
  await clickEl('[aria-label="Previous difference"]');
  check(
    "and ↑ goes back to the previous one",
    await waitFor(
      `(document.querySelector('.detail-b .detail-ln')?.innerText || document.querySelector('.detail-a .detail-ln')?.innerText) === '2'`,
    ),
    await detailLine(),
  );
  check(
    "the difference landed on is outlined in both panes, and counted",
    await waitFor(landedOutline),
    await stats(),
  );
  check(
    "clicking the same line in the same pane keeps the outline and count",
    (await clickDiffRow("a", 2)) && (await waitFor(landedOutline)),
    await stats(),
  );
  check(
    "clicking a different line in the same pane clears the outline but keeps the count",
    (await clickDiffRow("a", 1)) && (await waitFor(clearedOutline)),
    await stats(),
  );
  check("F7 lands in the left pane again", await f7Until(landedOutline), await stats());
  check(
    "clicking into the other pane clears the outline but keeps the count",
    (await clickDiffRow("b", 1)) && (await waitFor(clearedOutline)),
    `pointer reached ${(await js(`window.__lastDiffClick`)) ?? "none"}; ${await stats()}`,
  );
  check(
    "returning to the old landing does not revive its outline, and the count stays",
    (await clickDiffRow("a", 2)) && (await waitFor(clearedOutline)),
    await stats(),
  );
  check(
    "clicking another difference moves the count to it",
    (await clickDiffRow("a", 4)) &&
      (await waitFor(`document.querySelector('.diff-count')?.innerText === '2 of 3'`)),
    await stats(),
  );
  check(
    "clicking equal text after that keeps the new count",
    (await clickDiffRow("a", 1)) &&
      (await waitFor(`document.querySelector('.diff-count')?.innerText === '2 of 3'`)),
    await stats(),
  );
  // Back to the first difference, on the right, for the steps below.
  check("the click sets up the right pane", await clickDiffRow("b", 1));
  await f7Until(`document.querySelector('.detail-b .detail-ln')?.innerText === '2'`);
  const toolbarLayout = () =>
    js(`(() => {
      const box = (selector) => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, center: r.top + r.height / 2 };
      };
      const toolbar = box('.comparison-toolbar');
      const primary = box('.toolbar-primary');
      const differences = box('.diff-nav');
      const find = box('.find-nav');
      const utilities = box('.toolbar-utilities');
      const statsBox = box('.stats');
      const groups = [primary, differences, find, utilities];
      return {
        innerWidth,
        toolbarScrollWidth: document.querySelector('.comparison-toolbar').scrollWidth,
        toolbarClientWidth: document.querySelector('.comparison-toolbar').clientWidth,
        toolbar,
        primary,
        differences,
        find,
        utilities,
        statsBox,
        groupsInside: groups.every((g) => g.left >= toolbar.left && g.right <= toolbar.right),
        differenceLabel: document.querySelector('.diff-nav .toolbar-group-label')?.innerText,
        differenceCount: document.querySelector('.diff-count')?.innerText,
        differenceCountBox: box('.diff-count'),
        differenceNext: box('[aria-label="Next difference"]'),
        findLabel: document.querySelector('.find-nav .toolbar-group-label')?.innerText ?? null,
        findGroupLabel: document.querySelector('.find-nav').getAttribute('aria-label'),
        findPlaceholder: document.querySelector('.find-input').placeholder,
        findPlaceholderContrast: (() => {
          const input = document.querySelector('.find-input');
          const parse = (c) => c.match(/\\d+(\\.\\d+)?/g).slice(0, 3).map(Number);
          const lum = (rgb) => {
            const lin = rgb.map((v) => {
              const s = v / 255;
              return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
          };
          const fg = lum(parse(getComputedStyle(input, '::placeholder').color));
          const bg = lum(parse(getComputedStyle(input).backgroundColor));
          return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        })(),
        findAriaLabel: document.querySelector('.find-input').getAttribute('aria-label'),
        findInput: box('.find-input'),
        findCount: box('.find-count'),
        findCountText: document.querySelector('.find-count')?.innerText ?? '',
        findPrev: box('[aria-label="Previous match"]'),
        findNext: box('[aria-label="Next match"]'),
        statsText: document.querySelector('.stats')?.innerText.replace(/\\s+/g, ' ').trim(),
        refreshVisible: !!document.querySelector('[aria-label="Refresh"]'),
        themeVisible: !!document.querySelector('[aria-label^="Switch to "]'),
        foldersButton: (() => {
          const button = [...document.querySelectorAll('.toolbar button')].find(
            (b) => b.innerText.trim() === '← Folders',
          );
          if (!button) return null;
          const r = button.getBoundingClientRect();
          return {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
            title: button.title,
          };
        })(),
      };
    })()`);
  // Compact Find group: no visible label outside the field (placeholder plus
  // accessible name carry it), and the arrows sit beside the field, or beside
  // the match count when one is shown, with no reserved empty gap.
  const findGroupCompact = (layout) => {
    const countShown = layout.findCountText.trim().length > 0;
    const beforeArrows = countShown ? layout.findCount.right : layout.findInput.right;
    return (
      layout.findLabel === null &&
      layout.findGroupLabel === "Find" &&
      layout.findPlaceholder === "Find" &&
      layout.findPlaceholderContrast >= 4.5 &&
      layout.findAriaLabel === "Find in diff" &&
      layout.findPrev.left - beforeArrows >= 0 &&
      layout.findPrev.left - beforeArrows <= 12 &&
      layout.findNext.left - layout.findPrev.right >= 0 &&
      layout.findNext.left - layout.findPrev.right <= 12 &&
      layout.findInput.left - layout.find.left <= 12 &&
      layout.find.right - layout.findNext.right <= 12 &&
      layout.find.width <= layout.findNext.right - layout.findInput.left + 24
    );
  };
  const wideToolbar = await toolbarLayout();
  check(
    "wide toolbar keeps labeled groups and utilities on one controls row",
    Math.abs(wideToolbar.primary.center - wideToolbar.differences.center) <= 2 &&
      Math.abs(wideToolbar.differences.center - wideToolbar.find.center) <= 2 &&
      Math.abs(wideToolbar.find.center - wideToolbar.utilities.center) <= 2 &&
      wideToolbar.groupsInside &&
      wideToolbar.toolbarScrollWidth <= wideToolbar.toolbarClientWidth &&
      wideToolbar.differenceLabel === "Differences" &&
      wideToolbar.differenceCount === "1 of 3" &&
      Math.abs(wideToolbar.find.left - findLeftBeforePosition) <= 1 &&
      findGroupCompact(wideToolbar) &&
      // Room for the vertical bar that sets the Find group apart from Differences.
      wideToolbar.find.left - wideToolbar.differences.right >= 30 &&
      wideToolbar.statsBox.top >= wideToolbar.differences.bottom &&
      /1 modified 1 inserted 1 deleted 0 unimportant \d+ ms/.test(wideToolbar.statsText) &&
      wideToolbar.refreshVisible &&
      wideToolbar.themeVisible,
    JSON.stringify(wideToolbar),
  );
  win.setSize(1180, 900);
  await sleep(250);
  const intermediateToolbar = await toolbarLayout();
  check(
    "intermediate toolbar stays on one row while the actual groups fit",
    Math.abs(intermediateToolbar.primary.center - intermediateToolbar.differences.center) <= 2 &&
      Math.abs(intermediateToolbar.differences.center - intermediateToolbar.find.center) <= 2 &&
      Math.abs(intermediateToolbar.find.center - intermediateToolbar.utilities.center) <= 2 &&
      intermediateToolbar.groupsInside &&
      findGroupCompact(intermediateToolbar) &&
      intermediateToolbar.toolbarScrollWidth <= intermediateToolbar.toolbarClientWidth &&
      intermediateToolbar.refreshVisible &&
      intermediateToolbar.themeVisible,
    JSON.stringify(intermediateToolbar),
  );
  win.setSize(760, 900);
  await sleep(250);
  const narrowToolbar = await toolbarLayout();
  check(
    "narrow toolbar wraps whole groups intact without clipping or hiding utilities",
    narrowToolbar.find.top >= narrowToolbar.primary.bottom &&
      findGroupCompact(narrowToolbar) &&
      narrowToolbar.groupsInside &&
      narrowToolbar.toolbarScrollWidth <= narrowToolbar.toolbarClientWidth &&
      narrowToolbar.refreshVisible &&
      narrowToolbar.themeVisible,
    JSON.stringify(narrowToolbar),
  );
  // A huge count (hundreds of thousands) must not clip or push buttons out:
  // the whole groups wrap instead. Simulate the widest text and its reserve.
  await js(`(() => {
    const count = document.querySelector('.diff-count');
    count.textContent = '123456 of 123456';
    count.style.minWidth = '16ch';
    return true;
  })()`);
  await sleep(100);
  const hugeCountToolbar = await toolbarLayout();
  check(
    "huge difference count wraps whole groups without clipping buttons",
    hugeCountToolbar.differenceCount === "123456 of 123456" &&
      hugeCountToolbar.differenceCountBox.width >= 100 &&
      hugeCountToolbar.differenceNext.right <= hugeCountToolbar.differences.right &&
      hugeCountToolbar.findNext.right <= hugeCountToolbar.find.right &&
      hugeCountToolbar.groupsInside &&
      hugeCountToolbar.toolbarScrollWidth <= hugeCountToolbar.toolbarClientWidth &&
      hugeCountToolbar.refreshVisible &&
      hugeCountToolbar.themeVisible,
    JSON.stringify(hugeCountToolbar),
  );
  await js(`(() => {
    const count = document.querySelector('.diff-count');
    count.textContent = '1 of 3';
    count.style.minWidth = '6ch';
    return true;
  })()`);
  win.setSize(1400, 900);
  await sleep(250);
  await clickText(".menubar-title", "View");
  check(
    "Next and Previous Difference are no longer menu items",
    !(await js(
      `[...document.querySelectorAll('.menubar-panel [role^=menuitem]')].some((b) => /Difference/.test(b.innerText))`,
    )),
  );
  await clickText(".menubar-title", "View");
  // The arrows leave the editor focused, with the caret at the difference: typing carries on there.

  section("Editing, saving, merging, undo");
  await key("End");
  await type("!");
  check(
    "typing marks the side edited",
    await waitFor(`!!document.querySelector('.pane-header .edited')`),
  );
  check(
    "editing clears the outline once the comparison updates",
    await waitFor(
      `document.querySelectorAll('.diff-landed').length === 0 && !document.querySelector('.diff-count')?.innerText.includes(' of ')`,
    ),
  );
  check(
    "the status line shows the encoding, line endings, lines and size, marked edited",
    await waitFor(
      `document.querySelector('.file-status-b')?.innerText.replace(/\\s+/g, ' ').trim() === 'ASCII LF 5 lines 33 B (edited)'`,
    ),
    await fileStatus("b"),
  );
  await menu("File", "Save");
  check(
    "Cmd/Ctrl+S saves the active side to disk",
    await waitForFile(join(F, "right.txt"), (c) => c === "alpha\nBRAVO!\ncharlie\necho\nfoxtrot\n"),
    JSON.stringify(readFileSync(join(F, "right.txt"), "utf8")),
  );
  check(
    "saving clears the edited mark",
    await waitFor(`!document.querySelector('.pane-header .edited')`),
  );
  check(
    "and the status line shows the saved size",
    await waitFor(
      `document.querySelector('.file-status-b')?.innerText.replace(/\\s+/g, ' ').trim() === 'ASCII LF 5 lines 34 B'`,
    ),
    await fileStatus("b"),
  );
  // The re-diff makes the merge arrows live.
  await requireReady(
    "Merge arrow returns after saving",
    `!!document.querySelector('[aria-label="Copy to right"]')`,
  );
  await clickEl('[aria-label="Copy to right"]');
  check(
    "a merge arrow copies the change across",
    (await paneLines("b"))[1] === "bravo",
    JSON.stringify(await paneLines("b")),
  );
  await clickText(".menubar-title", "File");
  await clickText(".menubar-panel [role=menuitem]", "Save Right");
  check(
    "File > Save Right writes it",
    await waitForFile(join(F, "right.txt"), (c) => c.startsWith("alpha\nbravo\n")),
    JSON.stringify(readFileSync(join(F, "right.txt"), "utf8")),
  );
  const undoAt = Date.now();
  await menu("Edit", "Undo");
  check(
    "undo brings the change back",
    await waitFor(
      `[...document.querySelectorAll('.pane-b .row')].map((r) => r.querySelector('.txt')?.innerText ?? '')[1] === 'BRAVO!'`,
    ),
    JSON.stringify(await paneLines("b")),
  );
  // It compares again at once (no waiting for a typing pause), so the view is whole straight away.
  check(
    "and the comparison is complete again promptly",
    await waitFor(`!document.querySelector('.stats')?.innerText.includes('Comparing')`, 250),
    `${Date.now() - undoAt} ms`,
  );

  section("Launching again while running, and the unsaved-changes guard");
  const l1 = launch(join(F, "latin1.txt"), join(F, "other.txt"));
  check(
    "a second launch hands its files to the running copy",
    l1.output.includes("already running"),
  );
  win.webContents.once("will-prevent-unload", (e) => {
    unloadPrompts++;
    e.preventDefault(); // answer "Leave"
  });
  await open(l1.url);
  check("leaving with unsaved edits asks first", unloadPrompts === 1);
  check(
    "the launched comparison opens",
    await js(
      `[...document.querySelectorAll('.pane-title')].map((t) => t.title).join('|') === ${JSON.stringify(`${join(F, "latin1.txt")}|${join(F, "other.txt")}`)}`,
    ),
  );

  section("Saving keeps encoding and line endings");
  const latinFixture = join(F, "latin1.txt");
  const latinBytes = Buffer.from("caf\xe9s\r\nna\xefve\r\n", "latin1");
  const utf8Text = "cafés✓\r\nnaïve\r\n";
  const latinStatus = "Latin-1 CRLF 2 lines";
  const utf8Status = "UTF-8 CRLF 2 lines";
  async function saveConditions(bytes, status) {
    const missing = [];
    try {
      if (!readFileSync(latinFixture).equals(bytes)) missing.push("saved fixture bytes");
    } catch {
      missing.push("saved fixture bytes");
    }
    try {
      if (!(await fileStatus("a"))?.startsWith(status)) missing.push("encoding and CRLF status");
    } catch {
      missing.push("encoding and CRLF status");
    }
    return missing;
  }
  await clickEl(".pane-a .row", { dx: 120 });
  await key("End");
  await type("s");
  await menu("File", "Save");
  await requireObserved("Latin-1 save completes", () => saveConditions(latinBytes, latinStatus));
  check(
    "Latin-1 and CRLF are preserved",
    readFileSync(latinFixture).equals(latinBytes),
    readFileSync(latinFixture).toString("hex"),
  );
  check(
    "the status line says Latin-1 and CRLF",
    (await fileStatus("a"))?.startsWith(latinStatus),
    await fileStatus("a"),
  );
  await type("✓");
  await menu("File", "Save");
  check(
    "saving a character Latin-1 can’t hold asks to save as UTF-8",
    await waitFor(`document.querySelector('.confirm-dialog')?.innerText.includes('as UTF-8')`),
  );
  await clickEl(".confirm-dialog button.primary");
  await requireObserved("UTF-8 conversion completes", () =>
    saveConditions(Buffer.from(utf8Text), utf8Status),
  );
  check(
    "and afterwards the status line says UTF-8",
    (await fileStatus("a"))?.startsWith(utf8Status) &&
      readFileSync(latinFixture, "utf8") === utf8Text,
    await fileStatus("a"),
  );

  section("Outside changes");
  appendFileSync(join(F, "other.txt"), "added elsewhere\r\n");
  check(
    "a change made elsewhere is noticed",
    await waitFor(
      `document.querySelector('.notice')?.innerText.includes('changed on disk')`,
      10000,
    ),
  );
  await clickText(".notice button", "Reload");
  check(
    "Reload shows the new content",
    await waitFor(
      `[...document.querySelectorAll('.pane-b .txt')].some((t) => t.innerText === 'added elsewhere')`,
    ),
  );
  writeFileSync(join(F, "other.txt"), "cafe\r\nnaive\r\nmore\r\n");
  await key("F5");
  check(
    "F5 reloads too (and not the page)",
    await waitFor(
      `[...document.querySelectorAll('.pane-b .txt')].some((t) => t.innerText === 'more')`,
    ),
  );

  // Saving over an outside change asks first, naming the file, and leaves it untouched.
  await clickEl(".pane-b .row", { dx: 120 });
  await key("End");
  await type("!");
  writeFileSync(join(F, "other.txt"), "cafe\r\nnaive\r\nexternal, longer\r\n");
  await menu("File", "Save");
  check(
    "saving over an outside change prompts with Overwrite and Reload",
    await waitFor(
      `document.querySelector('.notice')?.innerText.includes('other.txt changed on disk') && [...document.querySelectorAll('.notice button')].some((b) => b.innerText === 'Overwrite') && [...document.querySelectorAll('.notice button')].some((b) => b.innerText === 'Reload')`,
    ),
    await js(`document.querySelector('.notice')?.innerText`),
  );
  check(
    "and the outside change is left untouched until then",
    readFileSync(join(F, "other.txt"), "utf8") === "cafe\r\nnaive\r\nexternal, longer\r\n",
    JSON.stringify(readFileSync(join(F, "other.txt"), "utf8")),
  );
  await clickText(".notice button", "Overwrite");
  check(
    "Overwrite writes the edits",
    await waitForFile(join(F, "other.txt"), (c) => c === "cafe!\r\nnaive\r\nmore\r\n"),
    JSON.stringify(readFileSync(join(F, "other.txt"), "utf8")),
  );
  // The same prompt's Reload discards the edits, shows the outside change, and refreshes
  // the version, so the next save goes through with no prompt.
  await clickEl(".pane-b .row", { dx: 120 });
  await key("End");
  await type("?");
  writeFileSync(join(F, "other.txt"), "cafe\r\nnaive\r\nreloaded externally\r\n");
  await menu("File", "Save");
  check(
    "a second outside change prompts again",
    await waitFor(
      `[...document.querySelectorAll('.notice button')].some((b) => b.innerText === 'Overwrite')`,
    ),
    await js(`document.querySelector('.notice')?.innerText`),
  );
  await clickText(".notice button", "Reload");
  check(
    "Reload shows the outside change and discards the edits",
    await waitFor(
      `[...document.querySelectorAll('.pane-b .txt')].some((t) => t.innerText === 'reloaded externally') && ![...document.querySelectorAll('.pane-b .txt')].some((t) => t.innerText.includes('?'))`,
    ),
    JSON.stringify(await paneLines("b")),
  );
  await clickEl(".pane-b .row", { dx: 120 });
  await key("End");
  await type("!");
  await menu("File", "Save");
  check(
    "saving after Reload needs no prompt",
    (await waitForFile(
      join(F, "other.txt"),
      (c) => c === "cafe!\r\nnaive\r\nreloaded externally\r\n",
    )) &&
      !(await js(
        `[...document.querySelectorAll('.notice button')].some((b) => b.innerText === 'Overwrite')`,
      )),
    JSON.stringify(readFileSync(join(F, "other.txt"), "utf8")),
  );

  section("The line details strip after a jump");
  writeFileSync(join(F, "det-a.txt"), "one\ntwo\nthree\nfour\n");
  writeFileSync(join(F, "det-b.txt"), "one\nTWO\nthree\nadded on the right\nfour\n");
  await open(launch(join(F, "det-a.txt"), join(F, "det-b.txt")).url);
  await clickEl(".pane-a .row", { dx: 120 }); // the caret on the left, line 1
  const strip = async () =>
    (
      await js(
        `[...document.querySelectorAll('.line-details .detail-line')].map((l) => l.innerText)`,
      )
    ).map((t) => t.replace(/[·¶]/g, " ").replace(/\s+/g, " ").trim());
  await key("F7");
  check(
    "on a changed line, the strip shows that line on both sides",
    JSON.stringify(await strip()) === JSON.stringify(["2 two", "2 TWO"]),
    JSON.stringify(await strip()),
  );
  await key("F7");
  check(
    "on lines only the other side has, it shows them, not the line below",
    JSON.stringify(await strip()) ===
      JSON.stringify(["(no line on this side)", "4 added on the right"]),
    JSON.stringify(await strip()),
  );
  await clickEl(".pane-a .row", { dx: 120 });
  check(
    "and after clicking, it follows the caret again",
    (await strip())[0] === "1 one",
    JSON.stringify(await strip()),
  );

  section("File details");
  await open(launch(join(F, "plain.txt"), join(F, "bom-crlf.txt")).url);
  check(
    "identical text in different encodings and line endings says so",
    (await diffCount()) === "Identical text; encoding and line endings differ",
    await stats(),
  );
  check(
    "each side shows its own",
    (await fileStatus("a")) === "ASCII LF 3 lines 14 B" &&
      (await fileStatus("b")) === "UTF-8 with BOM CRLF 3 lines 20 B",
    `${await fileStatus("a")} / ${await fileStatus("b")}`,
  );
  check(
    "and what differs is emphasised on both sides",
    (await js(
      `[...document.querySelectorAll('.fs-item.differs')].map((e) => e.innerText).join('|')`,
    )) === "ASCII|LF|UTF-8 with BOM|CRLF",
  );

  section("A final newline on one side only");
  writeFileSync(join(F, "nl-a.yml"), 'version: 2\nupdates:\n  - "x"\n');
  writeFileSync(join(F, "nl-b.yml"), 'version: 2\nupdates:\n  - "x"');
  await open(launch(join(F, "nl-a.yml"), join(F, "nl-b.yml")).url);
  const delRows = () =>
    js(`[...document.querySelectorAll('.pane-a .row.del .ln')].map((n) => n.innerText).join()`);
  check(
    "the final newline starts an empty line 4 on the left, as in an editor",
    (await delRows()) === "4" &&
      (await diffCount()) === "1" &&
      (await stats())?.startsWith("0 modified 0 inserted 1 deleted"),
    `${await delRows()} / ${await stats()}`,
  );
  check(
    "with nothing beside it on the right",
    (await js(`[...document.querySelectorAll('.pane-b .row.filler')].length`)) === 1,
  );
  check(
    "the status lines still count the file’s 3 lines",
    (await fileStatus("a"))?.includes("3 lines Newline at end") &&
      (await fileStatus("b"))?.includes("3 lines No newline at end"),
    `${await fileStatus("a")} / ${await fileStatus("b")}`,
  );
  check(
    "the merge arrow copies that line",
    (await js(`document.querySelector('[aria-label="Copy to right"]')?.title`)) ===
      "Copy left line 4 to the right",
  );
  await requireReady(
    "Final newline merge arrow is available",
    `!!document.querySelector('[aria-label="Copy to right"]')`,
  );
  await clickEl('[aria-label="Copy to right"]');
  check(
    "copying it across makes them identical",
    await waitFor(`document.querySelector('.diff-count')?.innerText === 'Identical'`),
    await stats(),
  );
  await clickText(".menubar-title", "File");
  await clickText(".menubar-panel [role=menuitem]", "Save Right");
  check(
    "and saving writes the newline",
    await waitForFile(join(F, "nl-b.yml"), (c) => c === 'version: 2\nupdates:\n  - "x"\n'),
    JSON.stringify(readFileSync(join(F, "nl-b.yml"), "utf8")),
  );
  await menu("Edit", "Undo");
  check(
    "undo takes it away again",
    (await waitFor(`document.querySelector('.diff-count')?.innerText === '1'`)) &&
      (await fileStatus("b"))?.includes("No newline at end"),
    `${await stats()} / ${await fileStatus("b")}`,
  );
  await clickText(".menubar-title", "File");
  await clickText(".menubar-panel [role=menuitem]", "Save Right"); // leave nothing unsaved
  check(
    "saving that removes it from the file again",
    await waitForFile(join(F, "nl-b.yml"), (c) => c === 'version: 2\nupdates:\n  - "x"'),
    JSON.stringify(readFileSync(join(F, "nl-b.yml"), "utf8")),
  );
  await clickEl(".pane-a .row", { dx: 120, index: 3 }); // the empty line 4
  await key("Backspace");
  check(
    "Backspace on the empty line removes the newline, as in an editor",
    (await waitFor(`document.querySelector('.diff-count')?.innerText === 'Identical'`)) &&
      (await fileStatus("a"))?.includes("No newline at end"),
    `${await stats()} / ${await fileStatus("a")}`,
  );
  await menu("Edit", "Undo");
  check(
    "and undo puts it back, unedited",
    (await waitFor(`document.querySelector('.diff-count')?.innerText === '1'`)) &&
      !(await js(`!!document.querySelector('.pane-header .edited')`)),
  );

  section("Prettify");
  await open(launch(join(F, "min.json"), join(F, "pretty.json")).url);
  check(
    "a minified file suggests Prettify",
    await waitFor(`document.querySelector('.notice')?.innerText.includes('looks minified')`),
  );
  check(
    "before: a one-line file against a formatted one, nearly every line differs",
    (await paneLines("a")).length === 1,
    JSON.stringify(await paneLines("a")),
  );
  await clickEl(".find-input");
  await type("fixture");
  await clickEl(".pane-a .txt");
  await key("f", [process.platform === "darwin" ? "meta" : "control"]);
  check(
    "Find focuses the toolbar and selects the existing query",
    await js(`(() => {
    const field = document.querySelector('.find-input');
    return document.activeElement === field && field.value === 'fixture' &&
      field.selectionStart === 0 && field.selectionEnd === field.value.length;
  })()`),
  );
  await key("Backspace");
  await clickText(".notice button", "Prettify");
  check(
    "Prettify formats both sides",
    await waitFor(
      `document.querySelector('.prettify-bar')?.innerText.includes('read-only') && document.querySelector('.file-status-a')?.innerText.includes('9 lines (prettified)')`,
    ),
  );
  check(
    "leaving one real difference",
    (await diffCount()) === "1" && (await stats())?.startsWith("1 modified"),
    await stats(),
  );
  check(
    "the toolbar button shows it is on, and so does View > Prettify",
    (await js(`document.querySelector('.prettify-button').getAttribute('aria-pressed')`)) ===
      "true" &&
      (await (async () => {
        await clickText(".menubar-title", "View");
        const c = await js(
          `document.querySelector('.menubar-panel [role=menuitemcheckbox]').getAttribute('aria-checked')`,
        );
        await clickText(".menubar-title", "View");
        return c;
      })()) === "true",
  );
  check(
    "the status line counts prettified lines",
    (await fileStatus("a"))?.includes("lines (prettified)"),
    await fileStatus("a"),
  );
  check(
    "Find falls through when Prettify is on",
    await js(`(() => {
    const [target, event] = ${findKey};
    return document.querySelector('.find-input').disabled && target.dispatchEvent(event);
  })()`),
  );
  const rightBefore = readFileSync(join(F, "pretty.json"), "utf8");
  await clickEl(".pane-b .row", { dx: 120 });
  await type("zz");
  await key("Backspace");
  await menu("File", "Save");
  await menu("Edit", "Undo");
  await sleep(300);
  check(
    "typing, Backspace, Save and Undo do nothing",
    !(await js(`!!document.querySelector('.pane-header .edited')`)) &&
      readFileSync(join(F, "pretty.json"), "utf8") === rightBefore &&
      (await diffCount()) === "1",
  );
  check(
    "the merge arrows are disabled, saying why",
    await js(
      `[...document.querySelectorAll('.merge')].every((b) => b.disabled && b.title.includes('read-only'))`,
    ),
  );
  check(
    "so are Save and Undo in the menu",
    await (async () => {
      await clickText(".menubar-title", "File");
      const d = await js(
        `[...document.querySelectorAll('.menubar-panel [role=menuitem]')].filter((b) => /^Save/.test(b.innerText)).every((b) => b.disabled)`,
      );
      await clickText(".menubar-title", "File");
      return d;
    })(),
  );
  writeFileSync(join(F, "pretty.json"), rightBefore.replace('"1.1.0"', '"2.0.0"'));
  await key("F5");
  check(
    "Refresh re-reads and prettifies again",
    await waitFor(
      `[...document.querySelectorAll('.pane-b .txt')].some((t) => t.innerText.includes('"2.0.0"')) && !!document.querySelector('.prettify-bar') && !document.querySelector('.prettify-bar').innerText.includes('Prettifying')`,
    ),
  );
  await clickText(".prettify-bar button", "Turn off");
  check(
    "turning it off restores the original texts and editing",
    (await waitFor(
      `!document.querySelector('.prettify-bar') && [...document.querySelectorAll('.pane-a .row .txt')].filter((t) => t.innerText).length === 1`,
    )) &&
      (await js(`document.querySelector('.prettify-button').getAttribute('aria-pressed')`)) ===
        "false",
  );
  await open(launch(join(F, "broken.json"), join(F, "pretty.json")).url);
  await clickEl(".toolbar .prettify-button");
  check(
    "a side that doesn't parse is shown as it is, with the reason",
    (await waitFor(
      `document.querySelector('.notice')?.innerText.includes(${JSON.stringify(`left file couldn't be prettified (Unexpected "}" at line 1, column 27)`)})`,
    )) && (await paneLines("a"))[0] === '{"name":"delta","version":}',
    await js(`document.querySelector('.notice')?.innerText`),
  );
  check(
    "while the other side is still formatted",
    (await paneLines("b"))[0] === "{" && (await paneLines("b")).length > 3,
  );
  await clickEl(".toolbar .prettify-button");
  await open(launch(join(F, "min.json"), join(F, "pretty.json")).url);
  await clickEl(".pane-b .row", { dx: 60 });
  await type("q");
  await clickEl(".toolbar .prettify-button");
  check(
    "with unsaved edits, Prettify asks first",
    await waitFor(
      `document.querySelector('.confirm-dialog')?.innerText.includes('Discard your changes')`,
    ),
  );
  await clickText(".confirm-dialog button", "Cancel");
  await sleep(300);
  check(
    "and cancelling keeps the edits, not prettified",
    await js(
      `!!document.querySelector('.pane-header .edited') && !document.querySelector('.prettify-bar')`,
    ),
  );
  await clickEl(".toolbar .prettify-button");
  await requireReady(
    "Discard dialog opens before confirming",
    `!!document.querySelector('.confirm-dialog')`,
  );
  await clickEl(".confirm-dialog button.primary");
  check(
    "discarding re-reads the file and prettifies it",
    (await waitFor(
      `document.querySelector('.file-status-b')?.innerText.includes('lines (prettified)')`,
    )) &&
      (await js(`!document.querySelector('.pane-header .edited')`)) &&
      !(await paneLines("b")).some((l) => l.includes("q")),
  );
  // Merging and saving, then Prettify: it must show what was saved, not the text as first opened.
  writeFileSync(join(F, "merge-a.json"), '{"name":"delta","version":"1.0.0"}');
  writeFileSync(join(F, "merge-b.json"), '{"name":"delta","version":"1.0.0","extra":true}');
  await open(launch(join(F, "merge-a.json"), join(F, "merge-b.json")).url);
  await clickEl('[aria-label="Copy to left"]');
  await sleep(300);
  await clickEl(".pane-a .row", { dx: 60 });
  await menu("File", "Save");
  await sleep(500);
  check(
    "a merge saved to disk",
    readFileSync(join(F, "merge-a.json"), "utf8").includes('"extra":true'),
  );
  await clickEl(".toolbar .prettify-button");
  check(
    "Prettify after saving shows the saved text",
    await waitFor(
      `document.querySelector('.file-status-a')?.innerText.includes('(prettified)') && [...document.querySelectorAll('.pane-a .txt')].some((t) => t.innerText.includes('"extra": true')) && document.querySelector('.diff-count')?.innerText === 'Identical'`,
    ),
    await stats(),
  );
  await clickText(".prettify-bar button", "Turn off");
  check(
    "and turning it off shows the saved text too",
    await waitFor(
      `!document.querySelector('.prettify-bar') && document.querySelector('.diff-count')?.innerText === 'Identical' && document.querySelector('.pane-a .txt')?.innerText.includes('"extra":true')`,
    ),
    await stats(),
  );

  win.webContents.once("will-prevent-unload", (e) => e.preventDefault());
  await open(launch(join(F, "left.txt"), join(F, "right.txt")).url);
  check(
    "Prettify is unavailable for plain text, saying why",
    await js(
      `document.querySelector('.prettify-button').disabled && document.querySelector('.prettify-button').title.includes('Prettify works on')`,
    ),
  );

  section("Comparing folders");
  await open(launch(L, R).url);
  check(
    "the folder comparison opens",
    await waitFor(`document.querySelectorAll('.frow').length > 0`),
  );
  check(
    "statuses: same, different, left only, right only",
    (await rowStatus("same.txt")) === "same" &&
      (await rowStatus("diff.txt")) === "different" &&
      (await rowStatus("left-only.txt")) === "left-only" &&
      (await rowStatus("right-only")) === "right-only",
  );
  check(
    "a folder with a difference inside is marked different",
    (await rowStatus("sub")) === "different",
  );
  check(
    "contents mode sees through equal size and date",
    (await rowStatus("tricky.txt")) === "different",
  );
  mkdirSync(join(L, "generated"));
  writeFileSync(join(L, "generated", "only.txt"), "generated content");
  check(
    "a new folder is visible with the default settings",
    await waitFor(`
    [...document.querySelectorAll('.folder-list .fname')].some((el) => el.textContent.includes('generated/'))
  `),
  );
  const editFolderIgnores = async () => {
    await clickEl(".toolbar .options-button");
    await clickText(".options-menu button", "Ignored folders");
    await requireReady(
      "ignored folder editor has focus",
      `
      document.querySelector('dialog[open] #folder-ignores-names') === document.activeElement
    `,
    );
  };
  const setFolderNames = (value) =>
    js(`(() => {
    const input = document.querySelector('#folder-ignores-names');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await editFolderIgnores();
  await setFolderNames("nested/path");
  await clickEl("dialog[open] button[type=submit]");
  check(
    "the editor rejects paths without changing the settings",
    await waitFor(`
    document.querySelector('dialog[open] [role=alert]')?.textContent.includes('not paths')
  `),
  );
  await setFolderNames("generated");
  await clickEl("dialog[open] button[type=submit]");
  check(
    "applying an ignored folder hides it after rescanning",
    await waitFor(`
    document.querySelector('.toolbar .options-button')?.textContent.includes('1 ignored') &&
    document.querySelectorAll('.folder-list .fname').length > 0 &&
    ![...document.querySelectorAll('.folder-list .fname')].some((el) => el.textContent.includes('generated/'))
  `),
  );
  await open(launch(L, R).url);
  check(
    "the folder ignore list persists after reopening",
    await waitFor(`
    document.querySelector('.toolbar .options-button')?.textContent.includes('1 ignored') &&
    document.querySelectorAll('.folder-list .fname').length > 0 &&
    ![...document.querySelectorAll('.folder-list .fname')].some((el) => el.textContent.includes('generated/'))
  `),
  );
  await editFolderIgnores();
  await setFolderNames("");
  await clickEl("dialog[open] button[type=submit]");
  check(
    "clearing the list restores the original folder comparison",
    await waitFor(`
    [...document.querySelectorAll('.folder-list .fname')].some((el) => el.textContent.includes('generated/'))
  `),
  );
  rmSync(join(L, "generated"), { recursive: true });
  await clickEl(".toolbar .options-button");
  await clickText(
    ".options-menu [role=menuitemradio], .options-menu button",
    "Size and modified date",
  );
  await requireReady("Size-and-date scan completes", `!document.querySelector('.scan-progress')`);
  await sleep(300);
  check(
    "size-and-date mode treats it as the same",
    (await rowStatus("tricky.txt")) === "same",
    await rowStatus("tricky.txt"),
  );
  await clickEl(".toolbar .options-button");
  await clickText(".options-menu [role=menuitemradio], .options-menu button", "Contents");
  await requireReady(
    "Contents scan completes before copying",
    `!document.querySelector('.scan-progress')`,
  );
  await sleep(300);
  await clickEl('[aria-label="Copy left-only.txt to the right"]');
  await sleep(600);
  check(
    "copying a file across writes it",
    readFileSync(join(R, "left-only.txt"), "utf8") === "only on the left\n",
  );
  check("and it now shows as the same", (await rowStatus("left-only.txt")) === "same");
  check(
    "by re-comparing just that entry, not rescanning both folders",
    /Updated after changes made elsewhere {2}entries=1/.test(
      logText().split("INFO  folders  Copied").pop(),
    ) && !/Comparing folders/.test(logText().split("INFO  folders  Copied").pop()),
  );
  await clickEl('[aria-label="Copy diff.txt to the right"]');
  check(
    "replacing a file asks first",
    await waitFor(`!!document.querySelector('.confirm-dialog')`),
  );
  await clickEl(".confirm-dialog button.primary");
  await sleep(600);
  check(
    "and replaces it after confirming",
    readFileSync(join(R, "diff.txt"), "utf8") === "left version\n",
  );
  await js(`document.querySelector('.folder-list').scrollTop = 0; true`);
  await clickEl('[aria-label="Copy sub to the right"]');
  check(
    "replacing a folder names what only the other side has, and says it will be deleted",
    await waitFor(
      `document.querySelector('.confirm-dialog')?.innerText.includes('only on the right and will be deleted: right-extra.txt')`,
    ),
    await js(`document.querySelector('.confirm-dialog')?.innerText`),
  );
  check(
    "the folder confirmation says ignored items stay in place",
    await waitFor(
      `document.querySelector('.confirm-dialog')?.innerText.includes('Ignored items stay in place')`,
    ),
  );
  await clickEl(".confirm-dialog button.primary");
  await sleep(600);
  check(
    "and afterwards the visible folder contents match",
    !existsSync(join(R, "sub", "right-extra.txt")) &&
      readFileSync(join(R, "sub", "nested.txt"), "utf8") === "one\n" &&
      (await rowStatus("sub")) === "same",
    await rowStatus("sub"),
  );
  check(
    "the real replace keeps destination ignores without importing source ignores",
    existsSync(join(R, "sub", ".git", "HEAD")) &&
      readFileSync(join(R, "sub", ".git", "HEAD"), "utf8") === "destination history\n" &&
      !existsSync(join(R, "sub", ".DS_Store")),
  );

  section("Keeping the folder comparison current");
  await sleep(1500); // the watch starts once the comparison is shown
  writeFileSync(join(R, "same.txt"), "changed by another program\n");
  check(
    "a file changed elsewhere updates its row, without a rescan",
    await waitFor(
      `(() => { const r = [...document.querySelectorAll('.frow')].find((r) => r.innerText.includes('same.txt')); return r?.classList.contains('st-different'); })()`,
      8000,
    ),
    await rowStatus("same.txt"),
  );
  writeFileSync(join(L, "brand-new.txt"), "new\n");
  check(
    "a new file appears, in order",
    await waitFor(
      `[...document.querySelectorAll('.frow')].some((r) => r.innerText.includes('brand-new.txt') && r.classList.contains('st-left-only'))`,
      8000,
    ),
  );
  rmSync(join(L, "left-only.txt"));
  rmSync(join(R, "left-only.txt"));
  check(
    "a file deleted on both sides disappears",
    await waitFor(
      `![...document.querySelectorAll('.frow')].some((r) => r.innerText.includes('left-only.txt'))`,
      8000,
    ),
  );
  // Pin the affected folder row's state before and after the write: it must start
  // as same, and the wait below only resolves when that exact row reaches different
  // after the write. An unrelated watcher event cannot satisfy this, a row that was
  // already different cannot pass, and a folder that never updates fails visibly.
  const subBefore = await rowStatus("sub");
  check("the sub folder starts as the same", subBefore === "same", subBefore);
  await js(
    `window.__subUpdated = new Promise((resolve) => {
      const row = () =>
        [...document.querySelectorAll('.frow')].find((r) =>
          r.querySelector('.fcell:not(.missing)')?.innerText.includes('sub'),
        );
      if (!row()?.classList.contains('st-same')) {
        resolve(false);
        return;
      }
      const observer = new MutationObserver(() => {
        if (row()?.classList.contains('st-different')) {
          observer.disconnect();
          resolve(true);
        }
      });
      observer.observe(document.body, { attributes: true, childList: true, subtree: true });
      setTimeout(() => {
        observer.disconnect();
        resolve(false);
      }, 8000);
    }); true`,
  );
  writeFileSync(join(R, "sub", "nested.txt"), "changed again\n");
  const subUpdated = await js(`window.__subUpdated`);
  const subAfter = await rowStatus("sub");
  check(
    "a change inside a folder updates the folder",
    subUpdated && subAfter === "different",
    subAfter,
  );
  check(
    "by updating just those entries, not scanning again",
    /Updated after changes made elsewhere/.test(logText()) && !/scanning again/.test(logText()),
  );
  await clickEl(".toolbar .options-button");
  check(
    '"Update automatically" is in the Compare by menu, on',
    (await js(
      `document.querySelector('.options-menu [role=menuitemcheckbox]')?.getAttribute('aria-checked')`,
    )) === "true",
  );
  await clickEl(".toolbar .options-button");
  // A compared folder deleted and put back whole (moved in, or Finder's Replace): the system
  // reports only the folder itself, nothing about what's inside it.
  const R_AWAY = join(T, "R-away");
  renameSync(R, R_AWAY);
  check(
    "a compared folder deleted elsewhere says so",
    await waitFor(
      `document.querySelector('.notice-error')?.innerText.includes("doesn't exist")`,
      8000,
    ),
    await js(`document.querySelector('.notice-error')?.innerText`),
  );
  const STAGED = join(T, "R-staged");
  cpSync(R_AWAY, STAGED, { recursive: true });
  writeFileSync(join(STAGED, "came-back.txt"), "only in the folder put back\n");
  renameSync(STAGED, R);
  check(
    "and putting a folder back under that name shows its contents",
    await waitFor(
      `!document.querySelector('.notice-error') && [...document.querySelectorAll('.frow')].some((r) => r.innerText.includes('came-back.txt') && r.classList.contains('st-right-only'))`,
      8000,
    ),
    await rowStatus("came-back.txt"),
  );
  rmSync(R, { recursive: true });
  renameSync(R_AWAY, R); // replaced in one step this time; the original is back for what follows
  check(
    "replacing it in one step does too",
    await waitFor(
      `![...document.querySelectorAll('.frow')].some((r) => r.innerText.includes('came-back.txt')) && [...document.querySelectorAll('.frow')].some((r) => r.innerText.includes('brand-new.txt'))`,
      8000,
    ),
  );
  writeFileSync(join(R, "same.txt"), "same\n");
  check(
    "and the folder put back is watched as before",
    await waitFor(
      `(() => { const r = [...document.querySelectorAll('.frow')].find((r) => r.innerText.includes('same.txt')); return r?.classList.contains('st-same'); })()`,
      8000,
    ),
    await rowStatus("same.txt"),
  );

  section("Copying a folder");
  mkdirSync(join(L, "many"));
  writeFileSync(join(L, "many", "first.txt"), "first\n");
  writeFileSync(join(L, "many", "second.txt"), "second\n");
  await clickEl('[aria-label="Rescan"]');
  const copyButton = '[aria-label="Copy many to the right"]';
  if (!(await waitFor(`!!document.querySelector(${JSON.stringify(copyButton)})`, 15000)))
    throw new Error("The new folder did not appear after rescanning");

  // Exercise the renderer's progress and Cancel controls against a held request,
  // not a real copy that can finish before the progress bar's display delay.
  // All other API calls still reach the server, including the real copy below.
  await js(`(() => {
    const fetchOriginal = window.fetch;
    let pendingCopy;
    window.copyFixture = { accepted: false, cancelled: false, restore: () => {
      window.fetch = fetchOriginal;
      pendingCopy?.(Response.json({ ok: false, cancelled: true }));
      delete window.copyFixture;
    }};
    window.fetch = (path, options) => {
      if (options?.method === "POST" && path === "/api/copy") {
        const body = JSON.parse(options.body);
        if (body.relPath === "many" && body.from === "left") {
          window.copyFixture.accepted = true;
          return new Promise((resolve) => { pendingCopy = resolve; });
        }
      }
      if (options?.method === "POST" && path === "/api/copy/cancel" && pendingCopy) {
        window.copyFixture.cancelled = true;
        pendingCopy(Response.json({ ok: false, cancelled: true }));
        pendingCopy = undefined;
        return Promise.resolve(Response.json({ ok: true }));
      }
      return fetchOriginal.call(window, path, options);
    };
    return true;
  })()`);
  try {
    await js(`document.querySelector(${JSON.stringify(copyButton)}).click(); true`);
    const showCancel = await waitFor(`(() => {
      const bar = document.querySelector('.copy-bar');
      return window.copyFixture.accepted && bar?.innerText.includes('Copying many') &&
        !!bar.querySelector('.copy-progress') && bar.querySelector('button')?.innerText === 'Cancel';
    })()`);
    check("a pending copy shows progress and Cancel", showCancel);
    check(
      "meanwhile Rescan and the other copy arrows wait",
      await js(`(() => {
        const arrows = [...document.querySelectorAll('.factions .merge')];
        return document.querySelector('[aria-label="Rescan"]')?.disabled &&
          arrows.length > 1 && arrows.every((button) => button.disabled);
      })()`),
    );
    if (showCancel) {
      await clickText(".copy-bar button", "Cancel");
      check(
        "Cancel reaches the held copy and restores the idle controls",
        await waitFor(`window.copyFixture.cancelled && !document.querySelector('.copy-bar') &&
          !document.querySelector('[aria-label="Rescan"]').disabled &&
          document.querySelector('.notice')?.innerText.includes('nothing was changed')`),
      );
    }
  } finally {
    await js("window.copyFixture.restore(); true");
  }

  if (await js("!!document.querySelector('.notice button')"))
    await clickText(".notice button", "Dismiss");
  await js(`document.querySelector(${JSON.stringify(copyButton)}).click(); true`);
  check(
    "the real copy writes both files and compares as the same",
    (await waitFor(
      `(() => {
      const row = [...document.querySelectorAll('.frow')].find((r) => r.innerText.includes('many'));
      return row?.classList.contains('st-same');
    })()`,
      15000,
    )) &&
      readFileSync(join(R, "many", "first.txt"), "utf8") === "first\n" &&
      readFileSync(join(R, "many", "second.txt"), "utf8") === "second\n",
    await rowStatus("many"),
  );

  section("Opening a file from the folder comparison and going back");
  await js(`document.querySelector('.folder-list').scrollTop = 0; true`);
  await js(
    `[...document.querySelectorAll('.frow')].find((r) => r.innerText.includes('tricky.txt')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`,
  );
  check(
    "double-clicking a file compares it",
    await waitFor(
      `!!document.querySelector('.diff-view') && document.querySelector('.pane-a .txt')?.innerText === 'aaaa'`,
    ),
  );
  win.setSize(1180, 900);
  await sleep(250);
  const foldersToolbar = await toolbarLayout();
  check(
    "Folders button stays visible and the toolbar stays on one row at 1180px",
    foldersToolbar.foldersButton?.title === "Back to the folder comparison" &&
      foldersToolbar.foldersButton.left >= foldersToolbar.primary.left &&
      foldersToolbar.foldersButton.right <= foldersToolbar.primary.right &&
      Math.abs(foldersToolbar.primary.center - foldersToolbar.differences.center) <= 2 &&
      Math.abs(foldersToolbar.differences.center - foldersToolbar.find.center) <= 2 &&
      Math.abs(foldersToolbar.find.center - foldersToolbar.utilities.center) <= 2 &&
      findGroupCompact(foldersToolbar) &&
      foldersToolbar.groupsInside &&
      foldersToolbar.toolbarScrollWidth <= foldersToolbar.toolbarClientWidth,
    JSON.stringify(foldersToolbar),
  );
  win.setSize(760, 900);
  await sleep(250);
  const narrowFoldersToolbar = await toolbarLayout();
  check(
    "Folders button stays visible when the toolbar wraps at 760px",
    narrowFoldersToolbar.foldersButton?.width > 0 &&
      narrowFoldersToolbar.foldersButton.left >= narrowFoldersToolbar.toolbar.left &&
      narrowFoldersToolbar.foldersButton.right <= narrowFoldersToolbar.toolbar.right &&
      findGroupCompact(narrowFoldersToolbar) &&
      narrowFoldersToolbar.groupsInside &&
      narrowFoldersToolbar.toolbarScrollWidth <= narrowFoldersToolbar.toolbarClientWidth &&
      narrowFoldersToolbar.refreshVisible &&
      narrowFoldersToolbar.themeVisible,
    JSON.stringify(narrowFoldersToolbar),
  );
  win.setSize(1400, 900);
  await sleep(250);
  writeFileSync(join(R, "brand-new.txt"), "new\n"); // now on both sides, the same
  await sleep(2000);
  await clickText(".toolbar button", "← Folders");
  check(
    "changes made while a file was open are already in the list",
    (await rowStatus("brand-new.txt")) === "same",
    await rowStatus("brand-new.txt"),
  );
  check(
    '"← Folders" returns to the list without rescanning',
    (await js(
      `!document.querySelector('.diff-view') && document.querySelectorAll('.frow').length > 0 && !document.querySelector('.scan-progress')`,
    )) === true,
  );

  section("Recent comparisons");
  await open(launch(GONE, R).url);
  await requireReady(
    "Recent fixture comparison shows folder rows",
    `document.querySelectorAll('.frow').length > 0`,
  );
  rmSync(GONE, { recursive: true });
  await open(`http://127.0.0.1:${PORT}/`);
  await requireReady("Recent comparisons load", `!!document.querySelector('.recents')`);
  const recents = await js(
    `[...document.querySelectorAll('.recents li, .recents .recent')].map((e) => e.innerText.replace(/\\s+/g, ' '))`,
  );
  check(
    "comparisons are listed on the start screen",
    recents.some((r) => r.includes("latin1.txt")) &&
      recents.some((r) => r.includes("L") && r.includes("R")),
    JSON.stringify(recents),
  );
  check(
    "a path that no longer exists is flagged",
    await js(
      `[...document.querySelectorAll('.recents .flag.warn')].some((f) => f.innerText === 'Not found')`,
    ),
  );

  section("Logging");
  const startMarker = /INFO {2}server {3}Delta started .*level=info/;
  const saveMarker = /INFO {2}files {4}Saved {2}path=\S+right\.txt bytes=\d+/;
  const actionMarkers = [
    ["file comparison", "ui.files Comparing files"],
    ["merge copy", "ui.merge Copied a change to the right"],
    ["undo", "ui.edit  Undo"],
    ["next difference", "ui.view  Next difference"],
    ["folder comparison", "ui.folders Compare by changed"],
    ["reload from disk", "ui.files Reloaded from disk"],
  ];
  await requireObserved("Server and renderer logs flush", () => {
    const text = logText();
    return [
      ...(startMarker.test(text) ? [] : ["server startup"]),
      ...actionMarkers.filter(([, marker]) => !text.includes(marker)).map(([label]) => label),
      ...(saveMarker.test(text) ? [] : ["file save"]),
      ...(text.includes("INFO  folders  Copied") ? [] : ["folder copy"]),
    ];
  });
  const text = logText();
  check("the server logs that it started", startMarker.test(text));
  check(
    "the page's actions are logged",
    actionMarkers.every(([, marker]) => text.includes(marker)),
    text.slice(-1500),
  );
  check(
    "so are saves and copies, with paths and sizes",
    saveMarker.test(text) && text.includes("INFO  folders  Copied"),
  );
  check(
    "file contents never are",
    !["bravo", "BRAVO", "charlie", "foxtrot", "only on the left", "caf"].some((w) =>
      text.includes(w),
    ),
  );
  const checkedNow = () =>
    js(
      `[...document.querySelectorAll('.menubar-panel [role=menuitemcheckbox]')].map((b) => b.getAttribute('aria-checked')).join()`,
    );
  await clickText(".menubar-title", "Help");
  check(
    "Help offers Debug Logging, Open Logs Folder, Copy Diagnostic Info and About Delta",
    (await js(
      `[...document.querySelectorAll('.menubar-panel [role^=menuitem]')].map((b) => b.innerText.replace('✓', '').trim()).join('|')`,
    )) === "Debug Logging|Open Logs Folder|Copy Diagnostic Info|About Delta",
  );
  check("Debug Logging starts off", (await checkedNow()) === "false");
  await clickText(".menubar-panel [role=menuitemcheckbox]", "Debug Logging");
  check(
    "turning it on says where the log is",
    await waitFor(`document.querySelector('.notice')?.innerText.includes('Debug logging is on')`),
  );
  await clickText(".menubar-title", "Help");
  check("and shows a check mark", (await checkedNow()) === "true");
  await clickText(".menubar-title", "Help"); // closes it
  await requireReady(
    "Recent comparisons are visible after closing Help",
    `!!document.querySelector('.recents') && !document.querySelector('.menubar-panel')`,
  );
  const debugRequest = /DEBUG server {3}POST \/api\/recents\/list {2}status=200/;
  await requireObserved("Debug request log flushes", () =>
    debugRequest.test(logText()) ? [] : ["successful recents request"],
  );
  check("requests are logged while it is on", debugRequest.test(logText()));
  check(
    "and it is saved for the next start",
    JSON.parse(readFileSync(join(DATA, "settings.json"), "utf8")).logLevel === "debug",
  );
  await clickText(".menubar-title", "Help");
  await js(`document.querySelector('.menubar-panel [role=menuitemcheckbox]').click(); true`); // its text now starts with ✓
  check(
    "turning it off clears the setting",
    (await waitFor(
      `document.querySelector('.notice')?.innerText.includes('Debug logging is off')`,
    )) && !("logLevel" in JSON.parse(readFileSync(join(DATA, "settings.json"), "utf8"))),
  );
  // A hidden window never has focus, which the real clipboard requires; capture what's written instead.
  await js(
    `window.copied = null; navigator.clipboard.write = async (items) => { window.copied = await (await items[0].getType('text/plain')).text(); }; true`,
  );
  await clickText(".menubar-title", "Help");
  await clickText(".menubar-panel [role=menuitem]", "Copy Diagnostic Info");
  await requireReady(
    "Diagnostic copy completes",
    `document.querySelector('.notice')?.innerText.includes('Diagnostic info copied')`,
  );
  const copied = (await js("window.copied")) ?? "";
  check(
    "Copy Diagnostic Info copies versions and recent entries",
    copied.includes("(browser version)") &&
      copied.includes("Interface: ") &&
      copied.includes("Latest log entries:"),
    copied.slice(0, 200) || (await js(`document.querySelector('.notice')?.innerText`)),
  );

  check("no errors in the page console", errors.length === 0, errors.join(" / "));
}

// ---- Failure evidence --------------------------------------------------------------------

// Artifacts contain no raw log text, URLs, paths, or fixture file contents in JSON.
// Keep recent *kinds* of diagnostic messages; existing console output is unchanged.
function diagnosticKind(message) {
  if (/failed to (?:load|fetch)|net::err_/i.test(message)) return "load-failed";
  if (/uncaught|(?:type|reference|syntax)error/i.test(message)) return "javascript-error";
  if (/timed? ?out|timeout/i.test(message)) return "timeout";
  if (/connection|econn|eaddrinuse/i.test(message)) return "connection";
  return "other";
}

function logTail(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 8192));
    const count = readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8", 0, count).split("\n").filter(Boolean).slice(-12);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Best effort evidence only. */
      }
    }
  }
}

async function captureFailureView(sectionName) {
  if (!win || win.isDestroyed() || !firstUrl) return {};
  if (new URL(win.webContents.getURL()).origin !== new URL(firstUrl).origin) return {};
  const probe = `(() => {
    const view = document.querySelector('.diff-view');
    const panes = [...(view?.querySelectorAll('.pane') ?? [])];
    const state = {
      view: document.querySelector('.file-browser') ? 'file-browser' : view ? 'file-diff'
        : document.querySelector('.frow') ? 'folder-diff' : 'other',
      focused: document.hasFocus(), visibility: document.visibilityState,
      paneRows: panes.map(p => p.querySelectorAll('.row').length),
    };
    // Only capture the two original synthetic fixture panes, never the browser,
    // path headers, window chrome, or any other comparison.
    const expected = ${JSON.stringify([join(F, "left.txt"), join(F, "right.txt")])};
    const titles = [...(view?.querySelectorAll('.pane-title') ?? [])].map(e => e.title);
    if (${JSON.stringify(sectionName)} !== 'Comparing files through the in-app file browser'
      || titles.length !== 2 || !titles.every((t, i) => t === expected[i]) || panes.length !== 2
      || document.querySelector('.file-browser, .confirm-dialog, .context-menu, [role="dialog"]'))
      return { state };
    const [a, b] = panes.map(p => p.getBoundingClientRect());
    const x = Math.max(0, Math.ceil(Math.min(a.left, b.left)));
    const y = Math.max(0, Math.ceil(Math.min(a.top, b.top)));
    const width = Math.floor(Math.min(innerWidth, Math.max(a.right, b.right))) - x;
    const height = Math.min(420, Math.floor(Math.min(innerHeight, a.bottom, b.bottom)) - y);
    return { state, clip: width > 0 && height > 0 ? { x, y, width, height } : null };
  })()`;
  const { state, clip } = await js(probe);
  if (!clip) return { state };
  const image = await win.webContents.capturePage(clip);
  const after = await js(probe);
  if (currentSection !== sectionName || JSON.stringify(clip) !== JSON.stringify(after.clip)) {
    return { state };
  }
  return { state, screenshot: image.isEmpty() ? undefined : image.toPNG() };
}

function retainFailureEvidence(checkpoint, prerequisite) {
  if (!evidenceDir || firstFailure) return;
  firstFailure = {
    checkpoint,
    prerequisite,
    section: currentSection,
    lastCheck,
    passes,
    failures,
    renderer: consoleLines.slice(-12).map((line) => ({
      level: /^\[(error|warning|info|debug)\]/.exec(line)?.[1] ?? "other",
      kind: diagnosticKind(line),
    })),
    server: [join(T, "server.log"), join(LOGS, "web.log")].flatMap((path) =>
      logTail(path).map(diagnosticKind),
    ),
    view: captureFailureView(currentSection).catch(() => ({})),
  };
}

async function writeFailureEvidence() {
  if (!firstFailure) return;
  const { view, ...failure } = firstFailure;
  let timer;
  try {
    const { state, screenshot } = await Promise.race([
      view,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({}), 1000);
      }),
    ]);
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, "failure.json"),
      JSON.stringify({ ...failure, state }, null, 2),
    );
    if (screenshot) writeFileSync(join(evidenceDir, "fixture.png"), screenshot);
  } catch {
    console.warn("E2E failure evidence could not be saved");
  } finally {
    clearTimeout(timer);
  }
}

// ---- Main --------------------------------------------------------------------------------

(async () => {
  let code = 1;
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on("data", (d) => {
        const m = /running at (http:\/\/\S+)/.exec(String(d));
        if (m) {
          firstUrl = m[1];
          resolve();
        }
      });
      server.on("exit", () => reject(new Error(`the server exited; see ${join(T, "server.log")}`)));
      setTimeout(() => reject(new Error("the server did not start")), 15000);
    });
    await app.whenReady();
    win = new BrowserWindow({
      width: 1400,
      height: 900,
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    win.webContents.on("console-message", (e) => {
      if (e.level === "error") errors.push(e.message.slice(0, 200));
      consoleLines.push(`[${e.level}] ${e.message.slice(0, 200)}`);
      if (consoleLines.length > 200) consoleLines.shift();
    });
    console.log(`Delta browser version: end-to-end checks (port ${PORT})`);
    await run();
    console.log(`\n${passes} passed, ${failures} failed`);
    code = failures ? 1 : 0;
  } catch (err) {
    retainFailureEvidence("suite stopped");
    console.error("\nStopped:", err.stack ?? err);
  } finally {
    try {
      await writeFailureEvidence();
      await stopServer();
      rmSync(T, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      // Cleanup failing must not mask the suite result or leave Electron hanging
      // until the job limit: report it and still exit with the real code (#234).
      console.warn(`E2E cleanup failed, ${T} may remain:`, err);
    } finally {
      app.exit(code);
    }
  }
})();
