import { describe, expect, it } from "vitest";
import { rendererUrlOverride } from "../../src/main/rendererTarget";

const dev = { ELECTRON_RENDERER_URL: "http://localhost:5173" };

describe("rendererUrlOverride", () => {
  it("honors the override when running unpackaged for development", () => {
    expect(rendererUrlOverride(dev, false)).toBe("http://localhost:5173");
  });

  it("ignores the override in a packaged app", () => {
    expect(rendererUrlOverride(dev, true)).toBeUndefined();
  });

  it("loads the bundle when no override is set, packaged or not", () => {
    expect(rendererUrlOverride({}, false)).toBeUndefined();
    expect(rendererUrlOverride({}, true)).toBeUndefined();
  });

  it("treats an empty override as unset", () => {
    expect(rendererUrlOverride({ ELECTRON_RENDERER_URL: "" }, false)).toBeUndefined();
  });
});
