import { spawn } from "node:child_process";

/** Opens a web address or a folder the way double-clicking it would (browser, Finder). */
export function openExternally(target: string): void {
  const [cmd, args] = ["open", [target]];
  spawn(cmd, args, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}
