/** What a build was made from, stamped in when it is built (see build-info.ts). */
export interface BuildInfo {
  version: string;
  /** Short commit ID, or null when the source had no Git history. */
  commit: string | null;
  /** Built outside CI. */
  dev: boolean;
}

declare const __DELTA_BUILD__: BuildInfo | undefined;

/** The running build. The fallback only applies to unbuilt code, such as unit tests. */
export const BUILD: BuildInfo =
  typeof __DELTA_BUILD__ === "undefined"
    ? { version: "unknown", commit: null, dev: true }
    : __DELTA_BUILD__;

const buildDetail = (b: BuildInfo) => [b.dev ? "dev" : null, b.commit].filter(Boolean).join(", ");

/** `0.3.0 (abc1234)`, `0.3.0 (dev, abc1234)` or `0.3.0 (dev)`. */
export function versionLine(b: BuildInfo): string {
  const detail = buildDetail(b);
  return detail ? `${b.version} (${detail})` : b.version;
}

/** The native About panel, which shows `applicationVersion (version)`. */
export function aboutPanelOptions(b: BuildInfo) {
  return { applicationName: "Delta", applicationVersion: b.version, version: buildDetail(b) };
}
