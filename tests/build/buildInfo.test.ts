import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildInfo } from "../../build-info";
import { aboutPanelOptions, versionLine } from "../../src/shared/buildInfo";

const root = mkdtempSync(join(tmpdir(), "delta-build-info-"));
writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("build stamp", () => {
  it("takes the version from package.json and marks builds outside CI as dev", () => {
    expect(buildInfo(root, {})).toEqual({ version: "1.2.3", commit: null, dev: true });
    expect(buildInfo(root, { GITHUB_ACTIONS: "true", GITHUB_SHA: "0123456789abcdef" })).toEqual({
      version: "1.2.3",
      commit: "0123456",
      dev: false,
    });
  });

  it.each([
    { version: "1.2.3", commit: "0123456", dev: false },
    { version: "1.2.3", commit: "0123456", dev: true },
    { version: "1.2.3", commit: null, dev: true },
    { version: "1.2.3", commit: null, dev: false },
  ])("shows the same version in both About boxes: %o", (build) => {
    const { applicationVersion, version } = aboutPanelOptions(build);
    expect(version ? `${applicationVersion} (${version})` : applicationVersion).toBe(
      versionLine(build),
    );
  });
});
