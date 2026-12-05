import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Theme } from "./components/Toolbar";
import { log } from "./log";

const THEME_KEY = "delta.theme";

function initialTheme(): Theme {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "light" || saved === "dark") return saved;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Everything App needs for the light/dark theme. */
export interface AppTheme {
  theme: Theme;
  changeTheme: (next: Theme) => void;
  toggleTheme: () => void;
}

/**
 * The light/dark theme: the saved choice (or the system one), applied before child
 * effects repaint canvases from its colours, with a short crossfade on change.
 */
export function useTheme(): AppTheme {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const pendingTheme = useRef<Theme | null>(null);

  // A layout effect, so the theme is applied before child effects repaint canvases from its colours.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  /**
   * Switches light and dark with a short crossfade: the browser snapshots the page before and
   * after (canvases included) and fades between them on the GPU, rather than animating the
   * colours of every element. Instant where unsupported, or when the system asks for reduced motion.
   */
  const changeTheme = (next: Theme) => {
    if (next === (pendingTheme.current ?? theme)) return;
    log.info("view", "Theme changed", { theme: next });
    if (
      !("startViewTransition" in document) ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return setTheme(next);
    // The transition applies the change a moment later; until then a second toggle must start
    // from this theme, not the one still on screen.
    pendingTheme.current = next;
    // The new theme must be on screen when the callback returns, so React renders synchronously.
    const transition = document.startViewTransition(() => flushSync(() => setTheme(next)));
    // The browser skips the animation (not the change) if, say, the window is hidden.
    transition.ready.catch(() => {});
    void transition.finished.finally(() => {
      if (pendingTheme.current === next) pendingTheme.current = null;
    });
  };

  const toggleTheme = () =>
    changeTheme((pendingTheme.current ?? theme) === "dark" ? "light" : "dark");

  return { theme, changeTheme, toggleTheme };
}
