import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BuildInfo } from "./src/shared/buildInfo";

const gitHead = (root: string): string | undefined => {
  // Only this project's own history: an unzipped copy may sit inside another repository.
  if (!existsSync(join(root, ".git"))) return undefined;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
};

export function buildInfo(
  root: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): BuildInfo {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  };
  const ci = env.GITHUB_ACTIONS === "true";
  const commit = (ci ? env.GITHUB_SHA : undefined) || gitHead(root);
  return { version, commit: commit ? commit.slice(0, 7) : null, dev: !ci };
}
