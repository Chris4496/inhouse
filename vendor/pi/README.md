# pi (vendored)

The pi agent harness, as used by Pi Desk. This is a copy of the source, so Pi Desk builds without any other repository and pi can be changed here directly.

- **Origin:** [Chris4496/pi-slm](https://github.com/Chris4496/pi-slm) at commit `eb88f88d`, a fork of [earendil-works/pi](https://github.com/earendil-works/pi) with changes for small local models (read, grep and edit tools, and the enhanced-read extension).
- **Licence:** MIT, see `LICENSE`.

## What is here

| Path | Contents |
| --- | --- |
| `packages/ai`, `agent`, `tui`, `coding-agent` | The four packages the app runs. |
| `packages/orchestrator` | Not used by the app; kept so `package-lock.json` stays valid. |
| `packages/coding-agent/examples/extensions/enhanced-read.ts` | Document, URL and image reading for the `read` tool. |
| `extensions/web-search/` | The web search tool and its Python bridge (from pi-slm's `.pi/extensions`). |
| `requirements.txt` | Python packages those two extensions need. |
| `AGENTIC-HARNESS-PLAN.md` | The plan for a small-model harness; not implemented yet. |

## Building

`npm run bundle` in the Pi Desk root installs this directory's dependencies, compiles the four packages and installs them into `build/runtime/agent`. It rebuilds when a source file here changes.

`packages/ai` is compiled with `tsgo` directly. Its own `npm run build` first regenerates the model catalogs from live provider APIs, which no longer matches this source.

## Updating from upstream

There is no automatic link. To take changes from pi-slm or upstream pi, copy or merge the files in by hand and rebuild.
