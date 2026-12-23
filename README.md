# Inhouse

[Visit the Inhouse website](https://chris4496.github.io/inhouse/)

A desktop assistant for everyday office work that runs a small language model on your own computer. No account or model API key is required.

It reads and creates PDF, Word, Excel and PowerPoint documents, compares passages, and saves files in a folder you choose. Web access is optional.

Inhouse is a shell around pi, an agent harness, with extensions that tune it for small models. pi's source is included in this repository under `vendor/pi`, unmodified, and everything pi needs ships inside the app.

Status: early. macOS (Apple Silicon) and Windows (x64).

## Install

Choose a signed build on [GitHub Releases](https://github.com/Chris4496/inhouse/releases) and check its release notes. Older test builds may be unsigned. If your operating system cannot verify the publisher, use a signed release or follow the development instructions below.

- On Apple Silicon, open the `.dmg` and drag Inhouse into Applications.
- On 64-bit Windows, run the `.exe` installer. The engine uses Vulkan with CPU fallback.

After the first model download, local work can run offline. In signed releases, **Settings → App updates** allows a manual check or optional checks and downloads at startup. This contacts GitHub independently of web search. Installation requires a confirmed restart. Save unsent drafts before restarting.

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
    ├─ python/                    standalone CPython with document readers, writers and ddgs
    └─ bin/                       fd, rg, OCR and Trash helpers
```

The model weights are not in the installer. On first run the app picks a model for the machine's memory (`models.catalog.json`), downloads it from Hugging Face with resume, and checks it against a pinned SHA-256.

| Memory | Model | Download |
| --- | --- | --- |
| 8 GB | Ling 3.0 Tiny, Q3_K_S | 3.3 GB |
| 16 GB | Ling 3.0 Tiny, Q4_K_M | 4.5 GB |
| 24 GB or more | Ornith 1.5 9B, Q4_K_M, with vision | 6.2 GB |

The picker under the message box lists compatible models, including smaller tiers. Sharp Spark X2.6 4B requires 16 GB and is opt-in. **Settings → Models** shows memory, vision support, local storage, free space and a speed estimate from longer replies on this computer. Verify rechecks the model checksums. Repair downloads missing or damaged files. Remove moves the app's own copy to the system trash. Shared Hugging Face weights stay in place. Switch models or recheck disk space from setup if the model fails to start.

## Chats and folders

Press Cmd/Ctrl+K to search chat titles, folders and message text, even when the sidebar is closed. Use the arrow keys to move through results and Enter to open a chat. **Recent** groups chats by date and **Folders** groups them by workspace. Use Tab to reach pin, rename and delete. Manual names take priority over background title generation. Press Cmd/Ctrl+F to find text in the current conversation, including older turns. Long conversations load in pages of 24 user turns.

The folder picker is optional: new chats can start without a folder, or in a folder you choose. Each chat retains its original folder (or no-folder state). Drafts and pending attachments are kept separately in memory until you quit. The app remembers files granted to each conversation after a message is accepted. Reattach a file if it came from a chat saved before grant tracking.

One chat can reply at a time. Read another chat while it works and use **Needs you** to return for a decision. The magnifying glass in the title bar searches the current chat. Enter and Shift+Enter move between matches. Escape returns to the message box. The circular arrow beside Copy regenerates a reply. Edit, retry and regenerate send a new message in the same chat, preserving previous replies and the current draft. Requests involving file changes open for review before resubmission.

## When a chat fills the model's memory

pi compacts a conversation when it nears the context window, between replies and between the tool steps of one reply. A single step can still fill the window and stop the reply with "length". The app handles that itself: when a reply is cut for length, it waits for pi's compaction, then asks the model to continue and repeats the user's request, up to three times. `INHOUSE_CONTEXT=16384 INHOUSE_SMOKE_ONLY=context npm run smoke` runs a conversation that outgrows a small window.

## Working with documents

The model calls `read(file, query?)`. The reader fits numbered text to the remaining context. When more text is available, the model can repeat the same call for the next section. A keyword or phrase searches the extracted text across pages and sheets and reports how many matching lines were returned. The reader tracks each file and query separately. A new request or a changed file starts fresh. A query such as `page 4` selects a PDF page. The bundled OCR helper handles scanned pages. PDF and workbook extraction has time and size limits, and the app flags incomplete extraction on the source card. Converted documents are cached per revision in a live chat. Web text can be reused for up to 15 minutes.

Select a linked page, line range or spreadsheet cell to see the excerpt the assistant received. Ambiguous references stay plain. The copy icon in the viewer copies the highlighted text or just the cited cell value. Open a **Sources** card to review and copy the combined excerpt from a file or page. This uses the saved conversation, even if the original has changed.

Expand activity above the reply to inspect a single read, see a calculation or revisit search results, including unopened links. External pages open in your browser when you follow a link.

**Compare text** highlights additions and removals in two excerpts, up to 500 nonempty lines each. Swap the files or select **Changes only** to skip unchanged lines. The values panel groups extracted values by source and links each matched value to its location. Calculator results appear alongside the expressions.

Ask for a filename with the desired extension. The writer accepts Markdown headings, emphasis, bullets and tables for Word and PDF, headings for slides, and CSV or Markdown tables for Excel. It can store local formulas, dates, currency and percentage formats. Excel evaluates formulas on open. The writer stages each document, reopens it to check the supplied content, and compares the saved bytes. This cannot establish that a model chose the right facts, totals or destination.

Successful writes appear below the answer with the recorded path and size. Use **Open** for supported documents or locate the file in Finder or File Explorer. If a later action in this chat replaces or removes a file, its earlier card shows what happened and hides the outdated shortcut. Unmatched calls remain unconfirmed after a restart. Declined changes stay visible without a retry prompt.

File status comes from recorded saves and deletions. If an operation fails or is interrupted, the app flags it and keeps completed files available. Expand **Assistant reply** to see the model's account. The app cannot verify a destination the model never attempted.

## What the assistant can touch

pi has no permission system, so `agent/extensions/guard.ts` is the boundary:

- Tools are limited to `read`, `grep`, `find`, `ls`, `write`, `delete`, `search`, `calculate` and `ask`. There is no shell.
- File tools work only inside the shared folder (if one is open) and on files the user attached. Without a folder open, file browsing and saving tools are disabled unless Full access is on.
- Replacing an existing file asks the user first.
- `delete` (`agent/extensions/delete.ts`) moves a file or folder to the Trash / Recycle Bin through the OS (`native/trash.swift` on macOS, `native/trash.cs` on Windows), and every delete asks the user first. The shared folder itself, the folders that hold it, the home folder and the folders directly in it cannot be deleted, and attached files can only be read.
- Full access requires system confirmation and expires when you quit unless you explicitly choose to remember it. It lets file tools leave the shared folder. Still refused: reading or saving hidden files and folders (where tools keep keys, tokens and shell history), `~/Library` (except iCloud Drive and other cloud drives), `~/AppData`, and `.env` files; and saving anywhere outside the home folder and external/data drives, or inside an app bundle. There is still no shell.
- Credentials and app data stay off limits inside the shared folder too, in case it is the home folder: `~/Library`, credential folders such as `~/.ssh`, the hidden files and folders directly in the home folder, and `.env` files (`agent/extensions/protect.ts`). `grep` searches hidden files, so it leaves out matches in any file the guard would refuse to open.
- Web access defaults to **Local only**. Click it to switch to **Web enabled**. The choice persists across restarts. Searches may send terms derived from document contents to external providers. When `read` opens a web page, it checks the address each connection goes to and refuses local addresses, including through redirects (`agent/extensions/safe-fetch.ts`).
- Only files the user picked or dropped can be attached. The "Open" button next to a saved file opens documents and images in their app; other types, which could run something when opened, are shown in Finder instead.
- A request allows up to 25 tool calls. Two consecutive results already seen in this request prompt a change of approach. A third consecutive repeat switches tools off for the reply. A new result resets the repeat count. Separately, three refused calls disable the tools and six stop the reply.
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
| `npm run test:agent` | Real pi child process with scripted local responses, persisted evidence, interrupted saves, approvals and benchmark overrides |
| `npm run test:supervisor` | Delayed titles, startup recovery, approvals and attachment grants with simulated processes |
| `npm run test:ui` | Isolated Electron tests with the production renderer and preload |
| `npm run test:bench` | Deterministic checks of the task generator, scoring, telemetry and comparisons |
| `npm run test:documents` | Offline OCR, document round trips, write safeguards and export grading using the bundled runtime |
| `npm run test:guard` | Deterministic tests of the access guard and its limits; no model involved |
| `npm run test:tools` | Compares what `read` and `grep` show the model with a saved snapshot; no model involved. `-- --update` rewrites it |
| `npm run smoke` | Headless test of model, agent, tools, guard and chat switching. Add `INHOUSE_SMOKE_WEB=1` or `INHOUSE_SMOKE_DOCS=<file>` for more |
| `npm run bench` | Runs a set of office tasks against the models, checks the answers and times them. See `bench/README.md` |
| `npm run bench:hard` | 20 seeded tasks for reasoning, tool use, recovery, multi-turn memory and mixed documents |
| `npm run bench:exports` | Six tasks graded by reopening Word, Excel, PowerPoint and PDF outputs |
| `npm run bench:trial -- …` | Run a baseline and one candidate across matched seeds, alternate their order and save an offline comparison |
| `npm run bench:compare -- before.json after.json` | Compare matched experiments, check for regressions and report paired latency |
| `npm run smoke:ui` | Drives the real window and saves screenshots to `build/smoke` |
| `npm run pack` | Unpacked app under `release/`. Use `npm run smoke:packaged -- --dir` to test it |
| `npm run dist` | Build installers and updater files for the current platform |
| `npm run smoke:packaged` | Verify the installer hashes, bundled tools and first-run screen without downloads |

Useful environment variables: `INHOUSE_DATA_DIR` and `INHOUSE_WORKSPACE` (keep test runs away from real data), `INHOUSE_MODEL` (force a catalog model), `INHOUSE_THEME` (`light` or `dark`).

If a model is already in the Hugging Face cache (`~/.cache/huggingface/hub`), the app uses it instead of downloading.

User data lives in `~/Library/Application Support/Inhouse`: `models/`, `sessions/`, `logs/` (a folder per launch; the last ten are kept), `settings.json`.

## Distribution and ongoing work

See the [release guide](docs/releases.md) for signing, notarization, updater metadata and isolated verification. Publishing a new signed build needs the platform credentials. Intel Macs and Linux remain outside the supported installer targets.

The [benchmark guide](bench/README.md) covers model and harness tuning. The [local trial results](docs/benchmark-results.md) compare two small models and identify the next changes to test. The [harness design](docs/agentic-harness-plan.md) describes further work on task tracking, validation and recovery.

## Licences

MIT for this repository. The runtime bundles pi (MIT), llama.cpp (MIT), CPython (PSF), markitdown (MIT), ddgs (MIT), fd (MIT/Apache-2.0) and ripgrep (MIT/Unlicense). The catalog models are published under MIT on Hugging Face, Sharp Spark under Apache-2.0; confirm that before distributing.
