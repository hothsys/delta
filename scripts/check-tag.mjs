// Checks that a proposed release tag names exactly the tested build: the version in
// package.json, a successful main Build run for the commit, and the version and commit inside
// that run's Mac app. It only reads; it never creates a tag or a release.
//
//   node scripts/check-tag.mjs v1.2.3 <full commit SHA>
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ARTIFACT = "delta-macos-latest";

/**
 * Every reason the tag can't be trusted; empty means it matches. `sources` does the reading:
 * versionAt(sha), tagCommit(tag) (null if there is no such tag), buildRun(sha) (null if no
 * successful main build) and builtApp(run) (null if the artifact is gone).
 */
export function checkTag(tag, sha, sources) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) return [`${tag} is not a vMAJOR.MINOR.PATCH tag.`];
  if (!/^[0-9a-f]{40}$/.test(sha)) return ["Give the full 40-character commit SHA."];
  const version = tag.slice(1);
  const problems = [];
  const declared = sources.versionAt(sha);
  if (declared !== version) problems.push(`package.json at ${sha} says ${declared}, not ${version}.`);
  const tagged = sources.tagCommit(tag);
  if (tagged && tagged !== sha) problems.push(`${tag} already points at ${tagged}, not ${sha}.`);
  const run = sources.buildRun(sha);
  const app = run && sources.builtApp(run);
  if (!app) {
    problems.push(`There is no tested build of ${sha} on main with a live ${ARTIFACT} artifact.`);
    return problems;
  }
  if (app.version !== version) problems.push(`The built app is ${app.version}, not ${version}.`);
  if (!app.hasCommit(sha.slice(0, 7)))
    problems.push(`The built app is not stamped with commit ${sha.slice(0, 7)}.`);
  return problems;
}

const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });

const github = {
  versionAt: (sha) => JSON.parse(run("git", ["show", `${sha}:package.json`])).version,
  tagCommit(tag) {
    // An unreadable remote throws, so it can't pass as "no such tag".
    const lines = run("git", ["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
      .split("\n")
      .filter(Boolean);
    // An annotated tag lists the commit on the peeled (^{}) line.
    const line = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
    return line ? line.split("\t")[0] : null;
  },
  buildRun(sha) {
    const runs = JSON.parse(
      run("gh", [
        ...["run", "list", "--workflow", "build.yml", "--commit", sha, "--branch", "main"],
        ...["--event", "push", "--status", "success", "--json", "databaseId,headSha"],
      ]),
    );
    return runs.find((r) => r.headSha === sha)?.databaseId ?? null;
  },
  builtApp(id) {
    const dir = mkdtempSync(join(tmpdir(), "delta-tag-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    try {
      run("gh", ["run", "download", String(id), "--name", ARTIFACT, "--dir", dir]);
    } catch (err) {
      console.error(String(err.stderr ?? err.message));
      return null;
    }
    const zip = readdirSync(dir).find((f) => f.endsWith("-mac.zip"));
    if (!zip) return null;
    const read = (path) =>
      execFileSync("unzip", ["-p", join(dir, zip), path], { maxBuffer: 512 * 1024 * 1024 });
    const plist = read("Delta.app/Contents/Info.plist").toString("utf8");
    const asar = read("Delta.app/Contents/Resources/app.asar");
    return {
      version: /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)</.exec(plist)?.[1],
      // The stamp is a quoted string in the built code, whichever quote the bundler picked.
      hasCommit: (short) => ['"', "'", "`"].some((q) => asar.includes(`${q}${short}${q}`)),
    };
  },
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [tag = "", sha = ""] = process.argv.slice(2);
  const problems = checkTag(tag, sha, github);
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(`${tag} matches the tested build of ${sha}. No tag or release was created.`);
}
