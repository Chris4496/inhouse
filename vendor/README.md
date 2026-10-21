# Vendored source

## pi

`vendor/pi` is an unmodified copy of [earendil-works/pi](https://github.com/earendil-works/pi), so Inhouse builds without any other repository.

- **Upstream commit:** `92ffae5228ff1d7f7f215e85106afd02cd916b0f` (pi 0.80.6 plus 27 commits, 2026-07). This is where [Chris4496/pi-slm](https://github.com/Chris4496/pi-slm) branched off; the app used to vendor pi-slm.
- **Copied:** the root `package.json`, `package-lock.json`, `LICENSE`, `README.md`, `biome.json`, `tsconfig*.json`, `.npmrc`, and `packages/ai`, `tui`, `agent`, `coding-agent` and `orchestrator`. `orchestrator` is not used by the app; pi's lockfile refers to it.
- **Licence:** MIT, see `vendor/pi/LICENSE`.

Nothing in `vendor/pi` is edited. Everything Inhouse changes about pi lives in `agent/extensions/`:

| pi-slm change | Where it is now |
| --- | --- |
| `read` shows at most 200 lines or 8 KB, with line numbers | `agent/extensions/enhanced-read.ts` |
| `grep` returns at most 20 matches or 8 KB | `agent/extensions/grep.ts` |
| enhanced-read (documents, URLs, folders, OCR) | `agent/extensions/enhanced-read.ts` |
| web search and its Python bridge | `agent/extensions/web-search/` |
| Python packages for those | `requirements.txt` |
| The small-model harness plan | `docs/agentic-harness-plan.md` |

pi-slm's other changes are not carried over because the app does not use them: the one-replacement `edit` tool and the `bash` wording (the app offers neither tool), the default system prompt (the app passes its own), and the `openai-responses` reasoning switch (the app talks to llama-server over `openai-completions`).

### Building

`npm run bundle` installs this directory's dependencies, compiles `ai`, `tui`, `agent` and `coding-agent`, and installs them into `build/runtime/agent`. It rebuilds when a source file here changes. `packages/ai` is compiled with `tsgo` directly, because its own `npm run build` first regenerates the model catalogs from live provider APIs.

### Updating

1. Run `npm run check`, `npm run test:guard`, `npm run test:tools`, `npm run smoke` and `npm run bench -- --runs 3` on the current version, and keep the bench report.
2. Replace `vendor/pi` with the same files from the new upstream tag, and update the commit above.
3. `npm run bundle -- --only agent --force`, then run the same checks. `test:tools` compares what `read` and `grep` show the model with `scripts/test-tools.snapshot.json`; a difference there is a change the model will notice.
4. Compare the bench report with the one from step 1.
