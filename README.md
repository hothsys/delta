<p align="center">
  <img src="src/renderer/src/assets/logo.svg" alt="Delta logo" width="220">
</p>

<h1 align="center">Delta</h1>

<p align="center">A fast, friendly app for comparing and merging text files and folders. Desktop app for macOS, or in your browser.</p>

Delta shows two text files or two folders side by side and makes their differences easy to read, review and merge. Edit either side right in the comparison, copy changes across with one click, and save.

<img src="docs/images/prettify.webp" width="838" alt="Two minified JSON files, each a single long line, then the same files after Prettify with their differences highlighted">

## Quick Start

**Download for macOS (Apple silicon):** [Download Latest Release](https://github.com/hothsys/delta/releases/latest) (DMG or ZIP). The build is not notarized by Apple, so if macOS blocks the first launch, follow the first-launch steps in [Installing and running](docs/installing.md).

To run from source instead, you need [Node.js](https://nodejs.org/) 22.12 or newer. Then, for the **browser version**:

```sh
git clone <this repository's URL> delta
cd delta
./start.command          # or double-click start.command
```

The first start installs what Delta needs and builds it (about a minute); then your browser opens Delta at http://localhost:5910.

For the **desktop app** instead: `npm install`, then `npm start`.

Both forms, updating and troubleshooting are covered in [Installing and running](docs/installing.md).

## Screenshots
<img src="docs/images/start.png" width="838" alt="The start screen">

<img src="docs/images/files.png" width="838" alt="Comparing two versions of a file">

<img src="docs/images/files-dark.png" width="838" alt="The same comparison in the dark theme">

<img src="docs/images/folders.png" width="838" alt="Comparing two folders (dark theme)">

## Documentation

| Page | What it covers |
|---|---|
| [Features](docs/features.md) | Comparing files, editing and merging, comparing folders |
| [Installing and running](docs/installing.md) | Desktop app and browser version, updating |
| [Troubleshooting](docs/troubleshooting.md) | Common start-up problems |
| [Logs](docs/logging.md) | Where logs are kept and how to turn on debug logging |
| [Keyboard shortcuts](docs/keyboard-shortcuts.md) | Shortcuts for both versions |
| [How the diff works](docs/how-the-diff-works.md) | The comparison engine and its performance |
| [Development](docs/development.md) | Commands, project structure and what Delta is built with |

## License

Delta is released under the [MIT License](LICENSE.md). Bundled third-party assets are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
