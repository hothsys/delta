// @vitest-environment happy-dom
import { render } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { Toolbar } from "../../src/renderer/src/components/Toolbar";

function toolbar(position: { index: number; total: number } | null) {
  return createElement(Toolbar, {
    whitespace: "exact",
    onWhitespaceChange: vi.fn(),
    ignoreCase: false,
    onIgnoreCaseChange: vi.fn(),
    ignoreComments: false,
    onIgnoreCommentsChange: vi.fn(),
    commentsAvailable: false,
    theme: "dark",
    onThemeChange: vi.fn(),
    stats: {
      equalLines: 0,
      unimportantLines: 0,
      modifiedPairs: 0,
      insertedLines: 0,
      deletedLines: 0,
      changeBlocks: 123456,
    },
    onDifference: vi.fn(),
    position,
    busy: false,
    elapsedMs: 1,
    canRefresh: true,
    onRefresh: vi.fn(),
    onHome: vi.fn(),
    find: {
      inputRef: null,
      query: "",
      onQueryChange: vi.fn(),
      position: null,
      onFind: vi.fn(),
      disabled: false,
    },
    prettify: { on: false, onToggle: vi.fn() },
  });
}

describe("Toolbar difference count", () => {
  it("reserves the widest count width even for hundreds of thousands", () => {
    const { container, rerender } = render(toolbar(null));
    const count = container.querySelector<HTMLElement>(".diff-count");
    expect(count?.textContent).toBe("123456");
    // "123456 of 123456" is 16 characters; the reserve must cover it in full
    // so the count is never clipped and the Find group never shifts.
    expect(count?.style.minWidth).toBe("16ch");

    rerender(toolbar({ index: 4, total: 123456 }));
    expect(count?.textContent).toBe("4 of 123456");
    expect(count?.style.minWidth).toBe("16ch");
    expect(container.querySelector('[aria-label="Next difference"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Next match"]')).not.toBeNull();
  });
});
