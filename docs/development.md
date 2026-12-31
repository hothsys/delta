# Development

```sh
npm install
npm run dev        # the desktop app with hot reload
npm run web:dev    # the browser version with hot reload
```

| Command | What it does |
|---|---|
| `npm run dev` | Run the desktop app in development mode |
| `npm run web:dev` | Run the browser version in development mode |
| `npm test` | Run the unit tests |
| `npm run test:e2e` | Build, then run end-to-end checks of the browser version in a real page |
| `npm run screenshots` | Build, then retake the README's screenshots and animation (`docs/images`). macOS only, needs `brew install webp`; the Screenshots workflow does it on a GitHub Mac runner. `npm run screenshots -- start.png` retakes just one. Only images that actually changed are rewritten |
| `npm run typecheck` | Type-check the whole project |
| `npm run build` | Build the app into `dist/app/` |
| `npm start` | Build and run the desktop app |
| `npm run web` | Run the browser version (same as `start.command`) |
| `npm run dist` | Clear `dist/installers/` and `dist/pr-screenshots/`, then build installers for your platform into `dist/installers/` (`npm run pack` clears both too) |
| `npm run dist:mac` | Build the macOS installer |
| `npm run clean` | Delete `dist/` (builds and installers); everything in it can be rebuilt |

Installers are configured in `desktop/electron-builder.yml`; they're unsigned unless you add code-signing credentials there (or `CSC_LINK` / `CSC_KEY_PASSWORD` in CI). The GitHub Actions workflow (`.github/workflows/build.yml`) builds the macOS installer only while a release is pending: on a push to `main` when the version in `package.json` has no tag yet. A release reuses that build. Once the version is tagged, merges skip the macOS build until the version is bumped. You can also run it by hand to test packaging, but a release never uses a manual run.

## Project structure

```
src/          the source code
  engine/       the diff engine (pure TypeScript, unit-tested)
  renderer/     the React interface (desktop and browser)
  main/         desktop: Electron main process, native menu
  preload/      desktop: the secure bridge between the interface and the main process
  server/       browser: the local server and its security checks
  node/         file, folder, recents, watching and logging code used by both
  shared/       types and the menu definition used everywhere
tests/        unit tests, and e2e/ (end-to-end checks of the browser version)
desktop/      how the desktop installers are built (electron-builder.yml, app icon)
web/          the browser version's start script (start.mjs, run by start.command), its server build config and the dev server script
start.command              start the browser version (macOS)
docs/         images/ (the screenshots in this README) and screenshots/ (the script that takes
              them, capture.mjs, and the demo project they show)
dist/         everything generated (not in git): app/ (compiled app), installers/
```

## Built with

[Electron](https://www.electronjs.org/), [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/), [Vite](https://vite.dev/) with [electron-vite](https://electron-vite.org/), [Vitest](https://vitest.dev/) and [electron-builder](https://www.electron.build/). Prettify uses [Prettier](https://prettier.io/) for JavaScript, TypeScript and CSS. The interface font is [Josefin Sans](https://github.com/ThomasJockin/JosefinSansFont-master) (SIL Open Font License).

## Version stamp and tag check

Each build is stamped with the version from `package.json` and the short commit ID; builds made outside CI are also marked `dev`. The desktop app shows it under **Delta > About Delta**, the browser version under **Help > About Delta**.

To prepare a release, merge the version bump to `main` and wait for its Build run. Tag a commit that has a green build, within 14 days, while its artifact is kept.

Before tagging, run the **Tag check** workflow with the proposed tag and the full commit SHA. It fails if there is no successful `main` build of that commit, if the built app's version or commit differs, or if the tag already points elsewhere. It does not create tags or releases.
