# Installing and running

Delta comes in two forms built from the same code. Pick whichever suits you; they share your list of recent comparisons.

| | Desktop app | Browser version |
|---|---|---|
| What it is | A regular app with its own window | A small local server, used in your web browser |
| Install | Download the installer from the latest release | Nothing to install beyond Node.js |
| Start it | From your Applications folder | `start.command` |
| Best for | Everyday use | Trying Delta, or machines where you'd rather not install apps |

## 1. The Mac installer (Apple silicon)

1. Open the [releases page](https://github.com/hothsys/delta/releases) and download `Delta-<version>-arm64.dmg` from the newest entry (a `.zip` of the same build is also there). Builds marked pre-release are betas for testing.
2. Open the `.dmg` and drag Delta to Applications.
3. The build isn't signed with an Apple Developer ID, so macOS blocks the first launch. The standard fix, in Terminal: `xattr -dr com.apple.quarantine /Applications/Delta.app` (that removes the "downloaded from the internet" flag Gatekeeper checks, and changes nothing else). Without Terminal: open Delta once, click **Done** on the warning, then go to **System Settings > Privacy & Security** and click **Open Anyway** next to Delta (the button is there for about an hour after the blocked attempt), enter your password, and confirm. After either path, Delta opens normally.

The published installer is Apple silicon (arm64) only. On any other Mac, use the browser version or build from source below; no other installers are published.

**To update:** download the newer `.dmg` from the releases page and drag Delta to Applications, choosing **Replace**. Your recent comparisons and settings are kept, since they live in your user settings folder, not in the app. The first launch of the new build may need the same first-launch step again, because each build is a new app.

## 2. Get the tools and the code

Only needed for the browser version or a source build; the installer above needs neither.

- **[Node.js](https://nodejs.org/) 22.12 or newer.** Check with `node --version`. The LTS installer from nodejs.org is fine; Homebrew, nvm and Volta installs work too.
- **Git**, to clone the repository (or download it as a ZIP from GitHub and unzip it).
- macOS.

```sh
git clone <this repository's URL> delta
cd delta
```

## 3a. The browser version

Delta's browser version runs a small server on your own computer (`127.0.0.1` only, never on the network) that does the file access, and shows the same interface as the desktop app in your browser.

**Start it:**
- **macOS:** double-click **start.command** in the project folder (or run `./start.command` in Terminal).
- **Anywhere:** `npm run web` does the same.

The first start installs Delta's dependencies and builds it, which takes a minute; later starts take a second or two. It also reinstalls or rebuilds by itself after you update the code. Your browser then opens Delta at **http://localhost:5910**; open as many tabs as you like. Delta keeps running in that window: press **Ctrl+C** there, or close the window, to stop it.

**Start with a comparison:** pass two files or two folders.

```sh
./start.command left.txt right.txt
./start.command ~/project-v1 ~/project-v2
```

**Stop or restart it:** press Ctrl+C in its window, or from any terminal:

```sh
./start.command --stop       # stop the running copy
./start.command --restart    # stop it and start again (after updating, say)
```

With npm: `npm run web -- --restart`.

Only one copy runs per port: starting Delta again while it's running (with or without paths) opens the running one in your browser, with the new comparison if you gave one. To use another port, add `--port <number>`.

One thing differs from the desktop app: Cmd/Ctrl+W, T and N stay with the browser.

**Security:** the server listens on your computer only (`127.0.0.1`), never on the network, and accepts file requests only from Delta's own page, so other websites you visit can't reach your files through it. Like any local web app, it trusts programs already running on your computer.

<img src="images/browser.png" width="838" alt="The browser version, with its menu bar">

## 3b. The desktop app from source

First install the build tools (including Electron) into `node_modules/`; this takes a minute or two:

```sh
npm install
```

Electron's app itself (about 100MB) is downloaded the first time you run `npm start` or `npm run dev`.

**Run it straight from the project:**

```sh
npm start        # build into dist/app/ and open Delta
```

(`npm run dev` also opens the desktop app, but it's for working on Delta's code: a development build that reloads as you edit. See [Development](development.md).)

**Or build an installer yourself:**

```sh
npm run dist     # creates installers for your platform in dist/installers/
```

| Platform | What you get | How to install |
|---|---|---|
| macOS | `Delta-<version>-<arch>.dmg` and `.zip` | Open the `.dmg` and drag Delta to Applications |

The first launch needs the same first-launch step as the published installer. To build the macOS installer explicitly, use `npm run dist:mac`.

**Opening a comparison from a terminal:** pass two files or two folders.

```sh
open -a Delta --args left.txt right.txt                 # macOS
```

## Updating

**Installed from the published DMG:** see the update line in section 1.

**Browser version or a source checkout:**

```sh
git pull
```

**Browser version:** start it as usual (or `./start.command --restart` if it's running). It notices the new code, reinstalls dependencies if they changed, and rebuilds itself.

**Desktop app run from the project:** `npm install`, then `npm start` (which rebuilds as it opens).

**Self-built installer:** `npm install`, then `npm run dist`, and install the new build over the old one, as in section 3b.
