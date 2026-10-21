# Inhouse

A desktop assistant for everyday office work that runs a small language model on your own computer. One install, no accounts, no API keys, no terminal.

It reads documents (PDF, Word, Excel, PowerPoint), compares files, searches the web, and saves what it writes into a folder you choose.

Inhouse is a shell around pi, an agent harness, with extensions that tune it for small models. pi's source is included in this repository under `vendor/pi`, unmodified, and everything pi needs ships inside the app.

Status: early. macOS on Apple Silicon only.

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
    └─ bin/                       fd, rg, OCR helper
```

The model weights are not in the installer. On first run the app picks a model for the machine's memory (`models.catalog.json`), downloads it from Hugging Face with resume, and checks it against a pinned SHA-256.

| Memory | Model | Download |
| --- | --- | --- |
| 8 GB | Ling 3.0 Tiny, Q3_K_S | 3.3 GB |
| 16 GB | Ling 3.0 Tiny, Q4_K_M | 4.5 GB |
| 24 GB or more | Ornith 1.5 9B, Q4_K_M, with vision | 6.2 GB |

The model's name under the message box opens a list of the models the machine can run: the automatic pick, plus the best tier of every other family in the catalog that fits its memory. Sharp Spark X2.5 4B (Q6_K_XL, 3.4 GB, needs 16 GB) is offered this way and is never picked automatically (`optIn` in the catalog). Switching restarts the model server and the chat on screen, so it is unavailable while a reply is being written; a model that is not downloaded yet leads to the download screen, which also offers the way back. The choice is kept in `settings.json`.

Only the 16 GB tier has been run so far.

## Chats and folders

Every conversation is a pi session file in the app's data directory. The sidebar lists them by day. A chat is first titled with the opening line of its first message; once the first reply is in, the model is asked for a short title (`src/core/titles.ts`), which replaces it and is kept in `titles.json`. That request goes straight to the model server, outside the chat, and is dropped if the user sends another message meanwhile. In the list, hovering a chat shows a button that moves it to the Trash. The sidebar can be hidden with the button at its top.

Each chat on screen has its own pi process. Leaving a chat while it is still replying keeps that process running in the background: the sidebar shows a spinner next to it, then a dot once the reply is in. Only one chat may be replying at a time, because they share one model server; other chats can be read meanwhile, and sending is blocked until the reply finishes or is stopped. Processes for chats that are neither on screen nor replying are stopped.

The folder button under the message box picks the folder for new chats. A chat keeps the folder it was started in, and files attached in a chat become readable again when it is reopened.

## When a chat fills the model's memory

pi compacts a conversation when it nears the context window, between replies and between the tool steps of one reply. A single step can still fill the window and stop the reply with "length". The app handles that itself: when a reply is cut for length, it waits for pi's compaction, then asks the model to continue and repeats the user's request, up to three times. `INHOUSE_CONTEXT=16384 INHOUSE_SMOKE_ONLY=context npm run smoke` runs a reply that outgrows a small window.

## Reading images

The catalog's smaller models cannot see images, so the read tool turns them into text first. pi's read tool runs a `tesseract` command for that; the app ships its own program under that name (`native/ocr.swift`), which uses the Vision framework built into macOS. It recognises text on the device, detects the language, and turns sideways photos upright before reading. Scanned PDFs without a text layer are not covered: only image files go through it.

## What the assistant can touch

pi has no permission system, so `agent/extensions/guard.ts` is the boundary:

- Tools are limited to `read`, `grep`, `find`, `ls`, `write`, `delete`, `search` and `ask`. There is no shell.
- File tools work only inside the shared folder (default `~/Documents/Inhouse`) and on files the user attached.
- Replacing an existing file asks the user first.
- `delete` (`agent/extensions/delete.ts`) moves a file or folder to the Trash, and every delete asks the user first. The shared folder itself, the home folder and the folders directly in it cannot be deleted, and attached files can only be read.
- Full access (Settings, off by default, confirmed in a system dialog) lets the file tools leave the shared folder. Still refused: reading `~/Library` (except iCloud Drive and other cloud drives), credential folders such as `~/.ssh` and `~/.aws`, and `.env` files; and saving anywhere outside the home folder and external drives, in hidden files or folders, or inside an app bundle. There is still no shell.
- Web access is the Search button in the message box. It is on at every launch; switching it off lasts until the app is quit. Addresses on the computer or the local network are refused.
- Each request has a budget. After three refused tool calls the tools are switched off and the model must answer in words; after six the reply is stopped. The same call is refused the third time, and a request may make 25 tool calls.
- Folder listings and file searches are capped at 100 entries. `ls` is the app's own (`agent/extensions/list.ts`): it can sort by date, and a cut-off listing says how many items are missing and that name order is not date order.
- pi reads its settings from the app's own data directory and never loads `~/.pi`, project `.pi` folders, `AGENTS.md`, skills or cloud provider keys.

Known gaps: a public web address that redirects to a local one is not caught, and `search` fetches the result pages it finds without going through the guard.

## Interface code

The window is React with Tailwind CSS (v4). Components carry utility classes; `src/renderer/ui.ts` holds the shared class sets for buttons, cards and chips, and `src/renderer/styles.css` holds the colour tokens for light and dark plus the styles for rendered Markdown. `npm run build` compiles the stylesheet with the Tailwind CLI. Tests find elements by `data-testid`, not by class.

The app icon is `build-resources/icon.png`, with `icon.icns` made from it for the bundle. The same mark is drawn in the window by `Logo` in `src/renderer/components.tsx`.

## Develop

Requirements: Node 22.19+, `uv`, and the Xcode command line tools (for `swiftc`). No other repository is needed.

```bash
npm install
npm run bundle     # builds build/runtime; needs network; about 560 MB
npm start          # run the app
```

`npm run bundle` compiles pi from `vendor/pi` and rebuilds it when a source file there changes. `vendor/pi` is an unmodified copy of upstream pi: change how pi behaves with an extension in `agent/extensions/` instead. `vendor/README.md` says which commit the copy is and how to update it. Rebuild parts with `--only agent,extensions,llama,python,bin`.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check |
| `npm run test:guard` | Deterministic tests of the access guard and its limits; no model involved |
| `npm run test:tools` | Compares what `read` and `grep` show the model with a saved snapshot; no model involved. `-- --update` rewrites it |
| `npm run smoke` | Headless test of model, agent, tools, guard and chat switching. Add `INHOUSE_SMOKE_WEB=1` or `INHOUSE_SMOKE_DOCS=<file>` for more |
| `npm run bench` | Runs a set of office tasks against the models, checks the answers and times them. See `bench/README.md` |
| `npm run smoke:ui` | Drives the real window and saves screenshots to `build/smoke` |
| `npm run pack` | Unpacked app in `release/mac-arm64` |
| `npm run dist` | DMG in `release/` |

Useful environment variables: `INHOUSE_DATA_DIR` and `INHOUSE_WORKSPACE` (keep test runs away from real data), `INHOUSE_MODEL` (force a catalog model), `INHOUSE_THEME` (`light` or `dark`).

If a model is already in the Hugging Face cache (`~/.cache/huggingface/hub`), the app uses it instead of downloading.

User data lives in `~/Library/Application Support/Inhouse`: `models/`, `sessions/`, `logs/`, `settings.json`.

## Not done yet

- **Signing and notarisation.** The build is unsigned, so it runs on the machine that built it but Gatekeeper blocks it elsewhere. `electron-builder.yml` has hardened runtime and entitlements ready; they are untested because that needs an Apple Developer ID.
- **Auto-update**, Intel Macs, Windows and Linux.
- **The small-model harness plan** in `docs/agentic-harness-plan.md` (task state, artifact store). The app only applies the general profile through pi's existing flags.

## Licences

MIT for this repository. The runtime bundles pi (MIT), llama.cpp (MIT), CPython (PSF), markitdown (MIT), ddgs (MIT), fd (MIT/Apache-2.0) and ripgrep (MIT/Unlicense). The catalog models are published under MIT on Hugging Face, Sharp Spark under Apache-2.0; confirm that before distributing.
