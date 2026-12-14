/**
 * The renderer URL to load instead of the bundled page, or undefined to load the bundle.
 *
 * electron-vite sets ELECTRON_RENDERER_URL while running `npm run dev` so the renderer is served
 * with hot reload. A packaged app never honors it: it always loads its own bundled renderer.
 */
export function rendererUrlOverride(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
): string | undefined {
  if (isPackaged) return undefined;
  return env.ELECTRON_RENDERER_URL || undefined;
}
