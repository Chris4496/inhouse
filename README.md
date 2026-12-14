# Inhouse

[Visit the Inhouse website](https://chris4496.github.io/inhouse/)

A desktop assistant for everyday office work that runs a small language model on your own computer. One install, no accounts, no API keys, no terminal.

It reads documents (PDF, Word, Excel, PowerPoint), compares files, searches the web, and saves what it writes into a folder you choose.

Inhouse is a shell around pi, an agent harness, with extensions that tune it for small models. pi's source is included in this repository under `vendor/pi`, unmodified, and everything pi needs ships inside the app.

Status: early. macOS (Apple Silicon) and Windows (x64).

## Install

Unsigned installers are published to GitHub Releases when a `v*` tag is pushed (`.github/workflows/release.yml`):

- **macOS (Apple Silicon):** Open the `.dmg`, drag **Inhouse** into **Applications**, then clear macOS's download quarantine once in Terminal before opening:
  ```bash
  xattr -cr /Applications/Inhouse.app
  ```
- **Windows (x64):** Run the `.exe` installer. If Windows SmartScreen appears, click **More info → Run anyway**. Uses `llama.cpp`'s Vulkan backend (NVIDIA, AMD, Intel GPUs, with CPU fallback) and Windows' built-in OCR.

## How it works

```
Inhouse.app
├─ Window (React)                 chat list, message box, folder picker, questions
├─ Main process (Electron)        owns the lifecycle below
│   ├─ Supervisor                 src/core/supervisor.ts
│   ├─ llama-server               loopback only, random port and key
│   └─ pi agents, RPC mode        one per live chat, on Electron's own Node
│        └─ extensions            guard, local-model, ask, delete, list, grep, enhanced-read, web-search
└─ Resources/runtime              built by `npm run bundle`
    ├─ agent/                     pi (built from vendor/pi) + extensions
    ├─ llama/                     pinned llama.cpp release
    ├─ python/                    standalone CPython with markitdown and ddgs
    └─ bin/                       fd, rg, OCR and Trash helpers
```

The model weights are not in the installer. On first run the app picks a model for the machine's memory (`models.catalog.json`), downloads it from Hugging Face with resume, and checks it against a pinned SHA-256.

| Memory | Model | Download |
| --- | --- | --- |
| 8 GB | Ling 3.0 Tiny, Q3_K_S | 3.3 GB |
| 16 GB | Ling 3.0 Tiny, Q4_K_M | 4.5 GB |
| 24 GB or more | Ornith 1.5 9B, Q4_K_M, with vision | 6.2 GB |

The model's name under the message box opens a list of the models the machine can run: the automatic pick, plus the best tier of every other family in the catalog that fits its memory. Sharp Spark X2.6 4B (Q6_K_XL, 3.4 GB, needs 16 GB) is offered this way and is never picked automatically (`optIn` in the catalog). Switching restarts the model server and the chat on screen, so it is unavailable while a reply is being written; a model that is not downloaded yet leads to the download screen, which also offers the way back. The choice is kept in `settings.json`.

Only the 16 GB tier has been run so far.

## Chats and folders

The starters prepare prompts for common document, research, file, and drafting tasks. All available tools remain enabled for every message (subject to the Search toggle and folder/attachment permissions). Search takes one query and returns links and snippets; the assistant can open a result with `read`.

Every conversation is a pi session file in the app's data directory. The sidebar lists them by day. A chat is first titled with the opening line of its first message; once the first reply is in, the model is asked for a short title (`src/core/titles.ts`), which replaces it and is kept in `titles.json`. That request goes straight to the model server, outside the chat, and is dropped if the user sends another message meanwhile. In the list, hovering a chat shows a button that moves it to the Trash. The sidebar can be hidden with the button at its top.

Each chat on screen has its own pi process. Leaving a chat while it is still replying keeps that process running in the background: the sidebar shows a spinner next to it, then a dot once the reply is in. Only one chat may be replying at a time, because they share one model server; other chats can be read meanwhile, and sending is blocked until the reply finishes or is stopped. Processes for chats that are neither on screen nor replying are stopped.

The folder button under the message box picks the folder for new chats. A chat keeps the folder it was started in, and files attached in a chat become readable again when it is reopened. Older chats keep their attachment history in the transcript. To read an older attachment outside the shared folder again, reattach it once. A reopened chat shows every message, also the ones pi has since summarised for the model (see below).

## When a chat fills the model's memory

pi compacts a conversation when it nears the context window, between replies and between the tool steps of one reply. A single step can still fill the window and stop the reply with "length". The app handles that itself: when a reply is cut for length, it waits for pi's compaction, then asks the model to continue and repeats the user's request, up to three times. `INHOUSE_CONTEXT=16384 INHOUSE_SMOKE_ONLY=context npm run smoke` runs a conversation that outgrows a small window.

## Reading documents and images

The assistant can look up a heading or phrase in a document or web page and cite line numbers in the extracted text. While the chat's assistant is running, converted documents are reused until the source file changes. Retrieved web text is reused for up to 15 minutes.

The catalog's smaller models cannot see images, so the read tool turns them into text first. pi's read tool runs a `tesseract` command for that; the app ships its own program under that name (`native/ocr.swift` using macOS Vision + PDFKit on macOS, `native/ocr.cs` using `Windows.Media.Ocr` + `Windows.Data.Pdf` on Windows). It recognises text on the device without bundling Tesseract or language data, and also serves as an automatic OCR fallback for scanned PDFs that have no embedded text layer.

## What the assistant can touch

pi has no permission system, so `agent/extensions/guard.ts` is the boundary:

- Tools are limited to `read`, `grep`, `find`, `ls`, `write`, `delete`, `search`, `calculate` and `ask`. There is no shell.
- File tools work only inside the shared folder (default `~/Documents/Inhouse`) and on files the user attached.
- Replacing an existing file asks the user first.
- `delete` (`agent/extensions/delete.ts`) moves a file or folder to the Trash / Recycle Bin through the OS (`native/trash.swift` on macOS, `native/trash.cs` on Windows), and every delete asks the user first. The shared folder itself, the folders that hold it, the home folder and the folders directly in it cannot be deleted, and attached files can only be read.
- Full access (Settings, off by default, confirmed in a system dialog) lets the file tools leave the shared folder. Still refused: reading or saving hidden files and folders (where tools keep keys, tokens and shell history), `~/Library` (except iCloud Drive and other cloud drives), `~/AppData`, and `.env` files; and saving anywhere outside the home folder and external/data drives, or inside an app bundle. There is still no shell.
- Credentials and app data stay off limits inside the shared folder too, in case it is the home folder: `~/Library`, credential folders such as `~/.ssh`, the hidden files and folders directly in the home folder, and `.env` files (`agent/extensions/protect.ts`). `grep` searches hidden files, so it leaves out matches in any file the guard would refuse to open.
- Web access is the Search button in the message box. It is on at every launch; switching it off lasts until the app is quit. When `read` opens a web page, it checks the address each connection goes to and refuses local addresses, including through redirects (`agent/extensions/safe-fetch.ts`).
- Only files the user picked or dropped can be attached. The "Open" button next to a saved file opens documents and images in their app; other types, which could run something when opened, are shown in Finder instead.
- Each request has a budget. After three refused tool calls the tools are switched off and the model must answer in words; after six the reply is stopped. The same call is refused the third time, and a request may make 25 tool calls.
- Folder listings and file searches are capped at 100 entries. `ls` is the app's own (`agent/extensions/list.ts`): it can sort by date, and a cut-off listing says how many items are missing and that name order is not date order.
- pi reads its settings from the app's own data directory and never loads `~/.pi`, project `.pi` folders, `AGENTS.md`, skills or cloud provider keys.

## Interface code

The window is React with Tailwind CSS (v4). Components carry utility classes; `src/renderer/ui.ts` holds the shared class sets for buttons, cards and chips, and `src/renderer/styles.css` holds the colour tokens for light and dark plus the styles for rendered Markdown. `npm run build` compiles the stylesheet with the Tailwind CLI. Tests find elements by `data-testid`, not by class.

The app icon is `build-resources/icon.png`, with `icon.icns` made from it for the bundle. The same mark is drawn in the window by `Logo` in `src/renderer/components.tsx`.

## Develop

Requirements: Node 22.19+, `uv`, and the platform helper compiler (Xcode Command Line Tools `swiftc` on macOS; .NET Framework 4.x `csc.exe` + Windows 10/11 SDK on Windows). No other repository is needed.

```bash
npm install
npm run bundle     # builds build/runtime; needs network; about 560 MB
npm start          # run the app
```

`npm run bundle` compiles pi from `vendor/pi` and rebuilds it when a source file there changes. `vendor/pi` is an unmodified copy of upstream pi: change how pi behaves with an extension in `agent/extensions/` instead. `vendor/README.md` says which commit the copy is and how to update it. Rebuild parts with `--only agent,extensions,llama,python,bin`.

Python packages are listed in `requirements.txt` and installed from `requirements.lock` (macOS) or `requirements.win.lock` (Windows), which pin every package with its hash; the command that regenerates each file is at its top. CI (`.github/workflows/ci.yml`) runs the checks and the tests that need no model on macOS and Windows on every push.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check |
| `npm run lint` | Lint with Biome |
| `npm run test:core` | Tests of the chat state, saved chats and the local-address check; needs nothing built |
| `npm run test:guard` | Deterministic tests of the access guard and its limits; no model involved |
| `npm run test:tools` | Compares what `read` and `grep` show the model with a saved snapshot; no model involved. `-- --update` rewrites it |
| `npm run smoke` | Headless test of model, agent, tools, guard and chat switching. Add `INHOUSE_SMOKE_WEB=1` or `INHOUSE_SMOKE_DOCS=<file>` for more |
| `npm run bench` | Runs a set of office tasks against the models, checks the answers and times them. See `bench/README.md` |
| `npm run smoke:ui` | Drives the real window and saves screenshots to `build/smoke` |
| `npm run pack` | Unpacked app in `release/mac-arm64` |
| `npm run dist` | DMG in `release/` |

Useful environment variables: `INHOUSE_DATA_DIR` and `INHOUSE_WORKSPACE` (keep test runs away from real data), `INHOUSE_MODEL` (force a catalog model), `INHOUSE_THEME` (`light` or `dark`).

If a model is already in the Hugging Face cache (`~/.cache/huggingface/hub`), the app uses it instead of downloading.

User data lives in `~/Library/Application Support/Inhouse`: `models/`, `sessions/`, `logs/` (a folder per launch; the last ten are kept), `settings.json`.

## Not done yet

- **Code signing and notarisation.** Release builds are unsigned (ad-hoc signed on macOS), so macOS users clear quarantine once with `xattr -cr` and Windows users click through SmartScreen. `electron-builder.yml` has hardened runtime and entitlements ready if an Apple Developer ID is added later.
- **Auto-update**, Intel Macs and Linux.
- **The small-model harness plan** in `docs/agentic-harness-plan.md` (task state, artifact store). The app only applies the general profile through pi's existing flags.

## Licences

MIT for this repository. The runtime bundles pi (MIT), llama.cpp (MIT), CPython (PSF), markitdown (MIT), ddgs (MIT), fd (MIT/Apache-2.0) and ripgrep (MIT/Unlicense). The catalog models are published under MIT on Hugging Face, Sharp Spark under Apache-2.0; confirm that before distributing.
