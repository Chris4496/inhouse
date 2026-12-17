# Local model and harness benchmarks

Each task goes through the desktop supervisor, local model server, pi agent, file tools and permission guard. The runner uses a fresh chat and a disposable copy of a synthetic workspace for every attempt. No model judge, paid API or web search is used. Only already installed weights are eligible. Quit the desktop app before measuring so it does not compete for memory.

## Choose a suite

| Command | Coverage | Reports |
| --- | --- | --- |
| `npm run bench` | 14 everyday tasks with a fixed office folder | `bench/results/` |
| `npm run bench:hard` | 20 seeded tasks and 92 checks of conflicting evidence, calculations, missing data and recovery after interruptions | `bench/hard/results/` |
| `npm run bench:exports` | Six seeded tasks and 64 checks, including 40 properties read from native Office files and PDFs | `bench/exports/results/` |

After `npm ci` and `npm run bundle`, list the tasks and run a short comparison on one installed model. These commands use the same seed, task set, time limit and sampling seed. Replace the two example filenames with the paths printed by the runner.

```sh
npm run bench:hard -- --list
npm run bench:hard -- --models ling-3.0-tiny-q4 --tasks ledger,choice,two-deliverables,mixed-invoice --seed 17 --sampling-seed 7 --workspace-key local-ab --timeout 120 --label standard
npm run bench:hard -- --models ling-3.0-tiny-q4 --tasks ledger,choice,two-deliverables,mixed-invoice --seed 17 --sampling-seed 7 --workspace-key local-ab --timeout 120 --label direct --instructions bench/variants/direct.md
npm run bench:compare -- before.json after.json --html bench/hard/results/comparison.html
```

For a broader test, run repeated trials and then reserve a new seed for validation. Multiple models run in sequence. Missing models are listed as skipped. If none run, the command fails.

```sh
npm run bench:hard -- --models ling-3.0-tiny-q4,sharp-spark-x2.6-4b-q6 --seed 17 --runs 3 --label baseline
npm run bench:exports -- --models ling-3.0-tiny-q4 --seed 91 --runs 2 --label holdout
npm run bench:report -- experiment.json
npm run test:bench
npm run test:documents
```

### Hard cases

- **Evidence** covers superseded terms, future effective dates, conflicting drafts, amendments, missing directory fields, Traditional Chinese and quoted instructions inside a document.
- **Calculation** requires reconciling ledger revisions, installment payments and competing supplier quotes.
- **Retrieval** requires finding two separated records in 8,000 lines and joining three schedules with a time-zone conversion.
- **Recovery** covers an overwrite the user refuses, a stopped save followed by reopening the chat, a required user choice and a stale filename.
- **Memory** changes a prior instruction or combines earlier evidence with a new lookup. These tasks reopen the session between turns.
- **Delivery** checks exact JSON, consistency across a CSV and a summary, and preservation of existing files.
- **Documents** generates a PDF containing a text cover and a scanned approval page, plus a multi-sheet workbook that requires a join and a cell citation.

The [generator](hard/suite.ts) varies values, names, codes and retrieval positions. The [Office fixture script](hard/office.py) uses bundled Python. Seeds are repeatable variations of the same templates. Hold out entire task families as well as seeds when checking generalization.

### Native exports

The [export tasks](exports/suite.ts) require actual `.docx`, `.xlsx`, `.pptx` and `.pdf` outputs. The [independent reader](exports/probe.py) reopens files after timing ends. It checks heading styles, table cells, leading zeros, numeric and date types, number formats, formulas and references, slide structure, visible PDF text, and cross-document consistency. A model saying it saved a file earns no credit by itself. Each output requires a confirmed write to the exact path. Missing or unexpected changes also fail the task.

The verifier reads recorded formulas without launching Excel. It checks structural and textual properties, not the visual polish of a presentation or the business validity of an arbitrary formula. The fixtures fit within its inspection limits of ten workbook sheets, 50 rows, 16 columns, ten PDF pages and ten Word tables.

## Tune one variable at a time

| Option | Meaning |
| --- | --- |
| `--models ID,ID` | Catalog IDs. Defaults to the preferred compatible tiers. |
| `--tasks ID,ID`, `--list` | Select tasks, or print their IDs, categories and titles without loading a model. |
| `--tools NAME,NAME` | Limit the local tools for the entire run. Only `read`, `grep`, `ls`, `find`, `calculate`, `ask`, `write` and `delete` are eligible. Omit for normal access. |
| `--resume FILE` | Continue a partial JSON report with the same test configuration. Completed attempts are preserved in a new report. |
| `--runs N` | Repeat the same inputs 1–100 times. Default 1. |
| `--seed N` | Fixture seed for generated suites. Unsigned 32-bit integer, default 1. |
| `--workspace-key NAME` | Use the same temporary folder name across paired runs on one machine. Creates the folder exclusively and removes it after the trial. Never pass a file path. |
| `--sampling-seed N` | Request a seed from the inference backend. Omit it to sample repeatedly. |
| `--thinking default\|on\|off` | Request a template thinking mode. Support depends on the model. Inspect measured thinking and output instead of assuming the flag worked. |
| `--temperature N` | Override generation temperature from 0 to 2. |
| `--max-output N` | Cap each model response, including tool calls, at 32–65,536 tokens. This cannot expand the provider's existing limit. |
| `--max-continuations N` | Allow 0–3 extra attempts after a length cutoff. Default 3. The same permission and tool budgets apply across attempts. |
| `--instructions FILE` | Append up to 4,000 characters of trusted test instructions to the normal prompt. The report records a hash. Keep the file with the experiment. |
| `--timeout N` | Per-task time budget, including follow-ups, in seconds. Default 360, maximum 3,600. |
| `--label NAME`, `--out DIR` | Identify the configuration and choose a local report directory. |
| `--suite DIR` | Use a custom folder containing `tasks.json` and `workspace/`. |

All overrides are scoped to the benchmark process. The model sees a working directory and a date in its prompt. By default the temporary folder changes each run. Use the same `--workspace-key` to keep that part of the prompt stable. Each invocation creates a fresh folder with a name derived from the key, refuses to reuse an existing folder, and records a path fingerprint in the report. Keep the system date in mind for comparisons across days. A fixture seed does not control model sampling. A fixed sampling seed can give identical repeats and cannot guarantee identical hardware timing. For normal variability, omit the sampling seed and repeat. For matched sampling experiments, run both configurations once per sampling seed and repeat across several seeds.

To test smaller tool sets, choose a consistent workload first. For example, run the same answer-only tasks with all local tools and again with `--tools read,ls,grep,calculate,ask`. The tool list is fixed across all chosen tasks and follow-ups. It cannot unlock web access or weaken the permission checks.

### Resume an interrupted experiment

Press Ctrl+C once to stop safely. The runner closes the agent and model, leaves the last completed attempt on disk, and prints a resume path. Repeat the original command with `--resume path/to/partial.json` added. Include the original options, including `--instructions` if used. The command checks the suite, grading version, ordered tasks, seeds, timeout, hardware tier, engine, model weights, harness fingerprint, context and inference options before loading a model. A different label or output directory is fine. Use a checkpoint from the same build.

The new JSON includes all completed attempts. It retries missing models, restarts the interrupted attempt in a new workspace and skips models that already finished. The Markdown report counts reused attempts. Keep the original file until the new run is complete. A resumed run has a cold model cache and, by default, a new temporary path, which can affect latency and output.

### Understand the reports

The current scoring version is 3. The `hard-v2` and `exports-v2` suites grade the first response and the order of relevant actions in addition to the final result. A scripted choice must actually be offered and selected. Reopened tasks require evidence on the appropriate turn. The comparison command rejects reports from different scoring or suite versions.

The JSON file is replaced atomically after each task. The Markdown summary is saved on completion. Default result directories are ignored by Git. Reports include synthetic replies and can contain local paths. Treat custom data and answers as private. The metrics do not store hidden reasoning text.

- **Strict success** requires every check, a completed interaction and any required user decision. **Checks met** gives partial credit. A result can meet content checks and fail because it timed out. Counts of tasks solved every time, sometimes and never distinguish consistency from one lucky pass.
- **Latency** runs from submitting the first message through the last answer, including tools, decision simulation and requested reopenings. Model load and post-run grading are separate. First text or thought measures the first streamed text or reasoning delta. First answer text measures visible text after tools in the first turn. Missing metrics remain unreported.
- **Cost and failures** include model turns, input and output tokens, cache reads, context peaks, timeouts, cutoffs, retries, compactions, refused calls and repeated calls in a user turn. Each attempt records per-generation timing and character counts, call fingerprints, local paths, outcomes and error categories. A deliberate decline also counts as a tool error. Repeated calls can be intentional.
- **Format diagnosis** identifies wrong keys, data types and values, invalid or absent JSON, and correct objects with unwanted commentary. The last case still fails. A single complete Markdown fence is accepted for a JSON chat answer. A JSON file must parse as written.

`npm run bench:compare -- before.json after.json` pairs each task and run number for the same model. It reports wins, losses, newly missed checks, and the median elapsed-time difference only for pairs that both passed. It rejects incomplete or duplicate attempts and mismatched fixture hashes, scoring versions, workloads, timeouts, platform, architecture, memory tier, engine and model weight identities. Keep other machine load comparable. The report records harness fingerprints and overrides so a deliberate change is visible. Two short runs are exploratory.

Add `--html comparison.html` for a self-contained, offline dashboard. Open the file locally, filter by lost or gained passes, unsolved tasks, unexpected file changes or timeouts, then expand a task for the missed checks. The dashboard omits raw replies and tool arguments. Failed checks and experiment labels may still contain sensitive text. Supply a new filename each time to preserve earlier reports.

Use `--model ID` to select a shared model in two reports, `--allow-context` to compare intentional `INHOUSE_CONTEXT` changes, `--json` for machine-readable output, or `--fail-on-regression` to fail when any previously passing pair regresses. For a stochastic model, examine repeated losses before treating an isolated change as a release blocker.

## Add a task

The [original task file](tasks.json) and [hard generator](hard/suite.ts) show the task format. A task has an `id`, `title`, `prompt`, optional `category` and `attach` paths, and a `checks` array. Optional `followUp` sends a second user message. `reopen: true` reloads the saved chat first. `confirm: "decline"` rejects replacement or deletion, `confirm: "stop"` interrupts at the decision, and `choose` selects an exact offered label. Other confirmations in the disposable workspace are accepted. Set `modified` on the suite to give fixtures known modification times.

| Check | Requirement |
| --- | --- |
| `{ "reply": "pattern" }`, `{ "replyLacks": "pattern" }` | Final text matches or excludes a case-insensitive regular expression |
| `{ "firstReply": "pattern" }`, `{ "firstExact": "READY" }` | Check the first answer in a multi-turn task by pattern or exact text |
| `{ "firstCall": "read", "path": "a.md" }`, `{ "offered": ["A", "B"] }` | First tool and optional target path, or exact set of options offered by a successful `ask` |
| `{ "maxWords": 200 }` | Word limit |
| `{ "tool": "read" }`, `{ "calls": "write", "count": 1 }` | Successful tool name matching a pattern, or an exact count of attempted calls. Optional `path` and `turn` restrict the count |
| `{ "read": "a.md" }`, `{ "followUpAvoid": "a.md" }` | Successful read of the specific path (optional `turn` is 1 or 2), or no tool use on that path during a follow-up |
| `{ "json": { "x": 1 } }`, `{ "exact": "READY" }` | Strict keys, values and types, or trimmed exact text. Optional `path` grades a file |
| `{ "file": "a.md", "matches": "pattern" }` | File exists and matches a regular expression |
| `{ "exists": "a.md" }`, `{ "gone": "a.md" }` | File presence or absence |
| `{ "changed": ["out/a.md"] }` | Only these file contents were added, changed or removed. An empty array requires no content changes |
| `{ "verified": "out/a.xlsx" }` | Matching successful write with a verified receipt |
| `{ "document": "out/a.xlsx", "field": "Costs!E2", "equals": "=B2*C2" }` | Independently read native property equals a value, or use `matches` for a text pattern |

Keep all fixture paths relative and free of symbolic links. Use only synthetic files intended for automatic editing. The runner rejects paths outside the workspace. It hashes files before and after a task. This detects changes in final content, not temporary writes later undone. Add a call-count check if the attempted action itself matters.
