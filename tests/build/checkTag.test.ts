import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain script, run by the Tag check workflow without a build
import { checkTag } from "../../scripts/check-tag.mjs";

const sha = "a".repeat(40);
const good = {
  versionAt: () => "1.2.3",
  tagCommit: () => null as string | null,
  buildRun: () => 7 as number | null,
  builtApp: () =>
    ({ version: "1.2.3", hasCommit: (s: string) => s === "aaaaaaa" }) as {
      version: string;
      hasCommit: (s: string) => boolean;
    } | null,
};

describe("checkTag", () => {
  it("passes when the tag, commit and tested build agree, tagged or not", () => {
    expect(checkTag("v1.2.3", sha, good)).toEqual([]);
    expect(checkTag("v1.2.3", sha, { ...good, tagCommit: () => sha })).toEqual([]);
  });

  it.each([
    ["another version in package.json", { versionAt: () => "1.2.4" }],
    ["a tag pointing elsewhere", { tagCommit: () => "b".repeat(40) }],
    ["no main build", { buildRun: () => null }],
    ["an expired artifact", { builtApp: () => null }],
    [
      "another version in the app",
      { builtApp: () => ({ version: "1.2.2", hasCommit: () => true }) },
    ],
    [
      "another commit in the app",
      { builtApp: () => ({ version: "1.2.3", hasCommit: () => false }) },
    ],
  ])("fails on %s", (_name, change) => {
    expect(checkTag("v1.2.3", sha, { ...good, ...change })).toHaveLength(1);
  });

  it("refuses a malformed tag or short SHA without reading anything", () => {
    expect(checkTag("1.2.3", sha, {})).toHaveLength(1);
    expect(checkTag("v1.2.3", "abc1234", {})).toHaveLength(1);
  });
});
