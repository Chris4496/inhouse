# Vendored source

## pi

`vendor/pi` is an unmodified copy of [earendil-works/pi](https://github.com/earendil-works/pi), so Inhouse builds without any other repository.

- **Upstream:** tag `v1.3.0`, commit `71023aec1546d6d677a65669c5665c0927ce0dd0` (2026-10-15).
- **Copied:** the root `package.json`, `package-lock.json`, `LICENSE`, `README.md`, `biome.json`, `tsconfig.json`, `tsconfig.base.json` and `.npmrc`, and all of `packages/`. The app runs seven of the packages (`tui`, `telemetry`, `codemode`, `mcp`, `ai`, `agent`, `coding-agent`); the rest are there because pi's lockfile refers to them.
- **Licence:** MIT, see `vendor/pi/LICENSE`.

Nothing in `vendor/pi` is edited. Everything Inhouse changes about pi lives in `agent/extensions/`:

| Change | Where |
| --- | --- |
| `read` shows at most 200 lines or 8 KB, with line numbers | `enhanced-read.ts` |
| `read` handles documents, URLs, folders, and images through OCR | `enhanced-read.ts` |
| `grep` returns at most 20 matches or 8 KB | `grep.ts` |
| The system prompt ends with `Current date:` and `Current working directory:`, as pi 0.80 had it; pi 1.x drops the date and wraps the folder in `<cwd>` | `prompt-end.ts` |
| Web search and its Python bridge | `web-search/` |

The first three and web search come from [Chris4496/pi-slm](https://github.com/Chris4496/pi-slm), the fork the app used to vendor. Its Python packages are in `requirements.txt` and its harness plan in `docs/agentic-harness-plan.md`. pi-slm's other changes are not carried over because the app does not use them: the one-replacement `edit` tool and the `bash` wording (the app offers neither tool), the default system prompt (the app passes its own), and the `openai-responses` reasoning switch (the app talks to llama-server over `openai-completions`).

## pi-ai-model-data

pi-ai compiles its model catalogs in from `packages/ai/src/providers/data`, which pi's repository does not hold: its release step generates them from live provider APIs. `vendor/pi-ai-model-data` is that folder from the published `@earendil-works/pi-ai@1.3.0` npm package (`dist/providers/data`), and it passes pi's own `check:model-data`. The bundle script copies it into place before building; the copy is ignored by git.

## Building

`npm run bundle` copies the model data in, installs pi's dependencies (`npm ci`), builds the seven packages in dependency order and installs them into `build/runtime/agent`. It rebuilds when a source file in those packages changes. Two packages use another script than `build`:

- `ai` uses `build:offline`, because `build` first regenerates the model catalogs from live provider APIs.
- `coding-agent` uses `build:unbundled`, because `build` also bundles the CLI with a script from pi's repository root. The app runs the unbundled `dist/rpc-entry.js`.

## Updating

1. On the current version, run `npm run check`, `npm run test:guard`, `npm run test:tools` and `npm run smoke`.
2. Replace `vendor/pi` with the same files from the new upstream tag, and update the commit above.
3. Replace `vendor/pi-ai-model-data` with `dist/providers/data` from `npm pack @earendil-works/pi-ai@<version>`.
4. Check the new `packages/coding-agent/package.json`: `PI_PACKAGES` in `scripts/bundle-runtime.mjs` must list every `@earendil-works` package it depends on, directly or not, in build order.
5. `npm run bundle -- --only agent --force`, then run the same checks. `test:tools` compares what `read`, `grep` and the end of the system prompt show the model with `scripts/test-tools.snapshot.json`; a difference there is a change the model will notice. Read the changelog's "Breaking Changes" for the RPC events and extension hooks the app uses.
6. Run `npm run smoke` a few times: the small model varies, so one pass or failure says little. `INHOUSE_CONTEXT=16384 INHOUSE_SMOKE_ONLY=context npm run smoke` checks a reply that outgrows the context window.
