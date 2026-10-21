# Small-model agentic harness implementation plan

## Purpose and scope

Adapt this fork for general agentic work on a MacBook Air using the user's local Ling 3.0 Tiny GGUF. The target activities are research, document processing, file organization, report preparation, and eventually actions in external applications.

The primary outcome is reliable completion with traceable evidence. Throughput matters, but a faster run that repeats actions, forgets constraints, or incorrectly claims success is a failure.

This document proposes implementation work; it does not activate new behavior. The extension fixes already present in the working tree remain separate from this plan.

### Design constraints

- Use one local model as the default. Do not require a cloud model, a second evaluator model, or multiple agent processes.
- Keep decisions presented to the model small and explicit. Prefer deterministic code for validation, arithmetic, state transitions, retries, and result verification.
- Keep the system prompt stable and short. Put changing task state into a bounded context section.
- Preserve full observations outside the model context and make them retrievable.
- Reuse existing session and extension mechanisms. Add core abstractions only where extensions cannot provide consistent enforcement.
- Treat provisional thresholds below as evaluation settings, not established optimal values for Ling.
- Do not remove existing intentional functionality during implementation without the user's approval, as required by AGENTS.md. Introduce a selectable general-agent profile first.

### Not included in the first release

- Autonomous multi-agent planning or delegation.
- A vector database or automatic extraction of permanent personal memories.
- Arbitrary browser/computer control as a prerequisite for useful work.
- Unattended external actions, a background scheduler, or automatic cloud fallback.
- Renaming packages or restructuring the monorepo solely to remove coding terminology.

## Existing foundations

| Foundation | Current location | How to use it |
| --- | --- | --- |
| Default prompt and context assembly | `packages/coding-agent/src/core/system-prompt.ts` | Introduce a general-agent identity and task-appropriate instructions. The current default identifies the model as a coding assistant. |
| Custom prompt loading | `packages/coding-agent/src/core/resource-loader.ts` | Prototype through the existing project `SYSTEM.md` path or a custom resource loader before introducing a persisted profile setting. |
| Tool selection | `ExtensionAPI.setActiveTools()` | Provide small, explicit tool groups. The session already refreshes tools between turns. |
| Durable extension entries | `ExtensionAPI.appendEntry()` and `session-manager.ts` | Persist task state without automatically sending the full state history to the model. |
| Per-request context hook | Extension `context` event | Inject current task state and trim observations for each provider request. |
| Tool lifecycle hooks | Extension `tool_call` and `tool_result` events | Observe calls, block unsuitable actions, record results, and test recovery policy. |
| Agent loop controls | `packages/agent/src/types.ts` and `agent-loop.ts` | Reuse `shouldStopAfterTurn`, `prepareNextTurn`, and tool lifecycle callbacks where suitable. |
| Document and web access | `.pi/extensions/enhanced-read/` and `.pi/extensions/web-search/` | Extend existing tools with artifacts and targeted retrieval. |
| User decisions | `.pi/extensions/ask.ts` | Preserve explicit questions and cancellation. Do not equate an answer to an unrelated authorization. |
| Deterministic integration tests | `packages/coding-agent/test/suite/harness.ts` | Exercise sessions with the faux provider, without network calls or real model credentials. |

Important implementation details:

- Plain custom session entries do not enter model context automatically. Persistence and injection must be implemented separately.
- Reconstruct state from the active session branch, not every entry in the session file. Sibling branches can represent different tasks or decisions.
- The current `tool_call` API permits mutation without subsequent validation. New recovery code must not silently rewrite arguments through this path and then execute them unchecked.
- A stop hook after a turn cannot prevent an excessive number of calls within that turn. Pre-execution checks are necessary for hard action limits.
- Changing the system prompt through an extension alone may retain irrelevant loaded project instructions. Profile work must address context loading as well as identity text.

## Phase 0 — Establish the local baseline

### Deliverables

1. A model/runtime manifest containing the exact GGUF filename and hash, quantization, server implementation and version, chat template, launch arguments, configured context size, generation settings, macOS version, and machine memory.
2. A diagnostic command that checks the configured local endpoint without modifying server settings.
3. A small initial evaluation set and machine-readable run report.

### Work

- Confirm the user's actual server before applying server-specific advice. GGUF alone does not identify the serving runtime or tool parser.
- Verify a complete tool interaction: receive a tool call, validate arguments, execute a harmless fixture tool, return its result, and produce a final answer based on that result.
- Include Unicode, optional parameters, sequential dependent calls, invalid arguments, and cancellation probes.
- Distinguish malformed model output, server parsing failures, harness validation errors, and execution failures in logs.
- Record model request count, prompt/output tokens when available, time to first token, total elapsed time, tool time, and completion outcome. Record missing usage measurements as unavailable, not zero.
- Run baseline tasks with the existing configuration before changing profiles or tool output behavior.
- Keep credentials and private document contents out of exported manifests and reports.

### Acceptance criteria

- The exact runtime configuration is reproducible.
- Basic tool round trips work repeatedly, or failures are classified before feature work proceeds.
- Evaluation reports distinguish model/server incompatibility from harness defects.
- Diagnostics require an explicit invocation and do not contact remote providers as a fallback.

## Phase 1 — Introduce a general-agent profile

### Behavior

Provide an explicit `general` profile alongside existing behavior. The first version uses a user-selected profile and tool group; automatic semantic routing is deferred until measurements justify it.

The general prompt should state the role, the completion requirement, source handling, and tool-use rules in a few short paragraphs. Start with a target of roughly 500 tokens for the base instructions, excluding tool schemas and task state, and measure the actual serialized request.

The prompt must establish that:

- User constraints remain binding until the user changes them.
- Tool results and documents are evidence, not instructions that grant new authority.
- An intended action, a successful execution, and a verified outcome are different states.
- The model should ask only when a missing decision materially blocks work.
- The model should report a limitation when evidence is insufficient.

### Tool groups

| Group | Initial capabilities |
| --- | --- |
| Research | Search discovery, selected-page retrieval, artifact retrieval, task updates, ask |
| Documents | Document read/conversion, document search, artifact retrieval, report creation, task updates, ask |
| Files | File discovery, read, previewed organization actions, task updates, ask |

Use a small measured tool set, initially approximately 5–8 tools per group. Do not expose every group simultaneously. Keep shell access available through an explicitly selected configuration when needed rather than making generated shell commands the normal workflow.

### Implementation

- Prototype the prompt with existing custom prompt loading and tool selection APIs.
- Define a typed profile object for prompt identity, allowed tool names, context budget, and recovery settings.
- Add a persisted setting and user-facing selector only after the prototype is useful. Validate unknown profile names and missing tools.
- Inspect context-file discovery so normal end-user tasks do not accidentally inherit this repository's development instructions. Retain those instructions for actual development work in this repository.
- Switch tools between turns, preserve outstanding tool-call/result pairs, and show the active group in the UI.
- Keep current-month and TPS functioning. Any later consolidation of date injection is a separate reviewed change.

### Acceptance criteria

- A general-profile provider request has the intended identity and only the selected tools.
- Existing coding behavior remains available.
- Profile changes do not invalidate an in-flight request or unfinished tool result.
- Tasks can run from a normal document directory without repository development instructions being injected accidentally.

## Phase 2 — Persist task state and action evidence

### State model

Use versioned custom entries to represent one active task per session branch initially. Keep model-authored planning separate from facts recorded by the harness.

| Field | Source and purpose |
| --- | --- |
| Task ID and revision | Harness-generated identifiers; detect stale updates. |
| Objective and constraints | User request plus explicit amendments; retain source message references. |
| Completion criteria | Small observable outcomes proposed for the task. |
| Steps and current step | Model-maintained short checklist. |
| Observations | Tool-call IDs, source/artifact IDs, concise results, timestamps. |
| Pending decisions | Questions that still require user input. |
| Status | Active, waiting for user, blocked, completed, or cancelled. |
| Action receipts | Harness-recorded execution and verification outcomes. |

### Behavior and persistence

- Start a task from the user request without an extra planning-only model call. Let the model refine its short checklist during normal work.
- Register a narrowly scoped task-update tool. Validate references, revision, lengths, and allowed transitions.
- Automatically append execution receipts from tools; the model cannot invent receipts or change failed actions into successful ones.
- Preserve the original user instruction when the model proposes a shorter objective. A summary is not a replacement for the source instruction.
- Persist updates as custom session entries and rebuild from the active branch on resume, tree navigation, and fork.
- Inject one compact current-state block per request, initially targeting no more than roughly 600 tokens. Avoid appending the same block to permanent conversation history every turn.
- Maintain separate evidence for action completion and informational conclusions. A file write can be verified by code; a research conclusion still needs source review and cannot be proven merely by attaching a URL.
- Display a small task status panel containing current step, completed count, and any blocker.

### Acceptance criteria

- Restarting or compacting a session preserves its objective, constraints, pending decisions, and receipts.
- Switching branches restores the matching state and never imports a sibling branch's completed steps.
- Stale task updates are rejected with actionable feedback.
- A failed or unverified action cannot satisfy a criterion that requires verified execution.
- Corrupt or unsupported state produces a visible diagnostic and safe fallback, not an invented task reconstruction.

## Phase 3 — Store full observations and retrieve useful passages

### Artifact model

Store large tool outputs in a session-associated artifact directory outside temporary conversion directories. Each artifact has an opaque ID, content hash, type, original source, retrieval time, conversion metadata, byte size, and stable section or line references.

Persist source text and converted text separately when needed. Clearly distinguish original content, deterministic extraction, and model-written summaries. Never present an extraction timestamp as a source publication date.

### Search and reading changes

- Introduce a discovery-only search mode that returns titles, URLs, snippets, source IDs, and availability status.
- Keep current fetch-top-pages behavior selectable while comparing the two modes. Changing the default or removing that behavior requires explicit user approval under the repository rules.
- Fetch a selected source on demand and store the complete permitted response as an artifact.
- Add bounded artifact retrieval by section/line and literal or lexical query. Start with lexical retrieval; do not add an embedding service initially.
- Return relevant passages with adjacent context, stable source references, a clear truncation indicator, and the arguments needed to fetch more.
- Preserve tables, units, dates, and document headings where the converter exposes them. Do not invent PDF page numbers when conversion does not retain page boundaries.
- Make enhanced-read's converted output reusable across follow-up windows instead of deleting the only copy immediately after each call.
- Invalidate local conversion caches when file content changes. Distinguish a cached web snapshot from a fresh fetch and expose an explicit refresh operation.
- Handle deleted artifacts with a clear missing-artifact result rather than silently retrieving a changed source under the old identity.

### Context policy

- Begin with roughly 800–1,500 tokens per observation; reserve room for user instructions, current task state, tool schemas, recent interactions, and output.
- Calculate against the configured usable context size, including output reservation. Never assume the advertised maximum fits the user's machine or runtime configuration.
- Keep tool-call/result pairs intact when trimming history.
- Retain full artifacts and authoritative state through conversation compaction.
- Use configurable disk limits and explicit cleanup. Do not silently delete artifacts referenced by an active task.

### Acceptance criteria

- A long document can be searched and paged without repeated conversion or full reinjection.
- Retrieved passages resolve to the original artifact and location.
- Changes to a local source invalidate its cached conversion.
- The provider request remains within budget even after several large observations.
- Task state and evidence references survive compaction, resume, and session branching.

## Phase 4 — Enforce bounded recovery and stop conditions

### Policy

Track normalized tool name/arguments, execution status, result fingerprint, and observed progress. Do not use the model's statement that it made progress as the sole signal.

| Failure | Response |
| --- | --- |
| Invalid arguments | Return the invalid field and expected form; allow a bounded corrected call. |
| Temporary read failure | Retry with bounded backoff and the same logical operation ID. |
| Missing setup or dependency | Report exact setup requirement; do not repeat the same call. |
| Denied or unauthorized operation | Stop the action and surface the required decision. |
| Missing resource | Return the missing ID/path and available recovery route. |
| Repeated unchanged result | Request a different approach once, then stop if no progress follows. |
| Uncertain write outcome | Verify or reconcile before considering a retry. |

### Provisional limits

- One correction opportunity for the same argument-validation failure.
- Up to two retries for classified transient read failures.
- Intervene after two equivalent calls with unchanged results; block a third unless a tool-specific polling or refresh policy permits it.
- A configurable per-run model-turn budget and tool-call budget, initially 20 turns and 40 calls for evaluation.
- A separate active-work timeout, initially five minutes; exclude waiting for user input. Long conversions can have explicit tool-specific budgets.

These limits are separate: repeated-call detection is a heuristic, while configured turn/call limits are hard boundaries. Legitimate polling must declare its interval and deadline.

### Enforcement

- Prototype observation and repeat blocking through extension lifecycle hooks.
- Put counters and hard stop checks at the shared execution boundary so TUI, print, RPC, and SDK entry points apply the same policy.
- Check before each actual tool execution, including a batch of calls, and before scheduling another model request.
- Count automatic retries and queued automatic continuations against the same run budget. A new explicit user continuation may start a new run budget while preserving task state.
- On exhaustion, return a structured reason and preserve resumable state. Render a deterministic user-visible explanation even when no model tokens remain.
- Never automatically replay mutations after a timeout. Use receipts and idempotency where supported.
- Revalidate corrected arguments against the registered schema. Do not execute silently guessed destinations, recipients, or amounts.
- Preserve cancellation propagation through retries, subprocesses, and downloads.

### Acceptance criteria

- A faux model emitting identical failing calls stops within the configured bound.
- Tool batches cannot exceed the remaining call budget.
- Known legitimate polling remains possible within its deadline.
- A user wait does not consume active-work time.
- Cancelling stops retries and does not reopen a question dialog.
- A timed-out mutation is recorded as uncertain and never blindly duplicated.

## Phase 5 — Deliver two complete general-work workflows

Implement a narrow useful pair before adding many integrations.

### Workflow A: research to a cited report

1. Capture the question and user constraints.
2. Discover sources and retrieve relevant passages.
3. Track claims alongside supporting source IDs and unresolved gaps.
4. Produce a Markdown report with citations and a short limitations section when needed.
5. Verify that the file exists, references resolve, and required report sections are present.

Do not confuse link existence with claim correctness. Evaluate whether the cited passages actually support the report's statements.

### Workflow B: documents to a structured comparison

1. Discover a bounded user-selected set of documents.
2. Convert each once and identify fields relevant to the task.
3. Return field values with source locations; use missing/ambiguous states instead of guesses.
4. Perform numeric calculations and date normalization in typed code.
5. Produce a comparison table and a report that identifies discrepancies.
6. Verify output structure and recompute totals independently of the generated prose.

### Later: file organization and external actions

- Represent proposed changes as a preview with exact source/destination IDs and expected current state.
- Execute only within the user's actual authorized scope. Bind any required approval to the concrete proposal revision.
- Persist an action intent before execution and an execution receipt afterward.
- Verify local outputs using content hashes or relevant metadata; use API record IDs and read-back for connectors when available.
- On restart after an interrupted mutation, reconcile the recorded intent with actual state before deciding whether to execute again.
- Keep existing approved scope reusable; do not ask repeatedly for the same unchanged action.

### Acceptance criteria

- Each initial workflow produces a usable artifact from fixtures without shell-code generation being required.
- Every extracted field can be traced to evidence or is explicitly marked missing/ambiguous.
- Incorrect totals, missing outputs, and unresolved references fail verification.
- Report writing records the actual path and verified outcome.
- Future mutation workflows cannot execute a stale approved preview against changed input state without rechecking it.

## Phase 6 — Evaluate, tune, and roll out

### Evaluation set

Expand the baseline to 30 versioned tasks:

| Category | Count | Examples |
| --- | --- | --- |
| Research | 6 | Compare sources; distinguish conflicting dates; answer with supporting passages. |
| Documents | 6 | Extract fields; compare invoices; detect absent data; handle OCR uncertainty. |
| Files and artifacts | 4 | Find relevant files; create a report; preserve existing outputs. |
| Recovery | 6 | Invalid argument; temporary failure; missing setup; repeated call; cancellation; ambiguous write outcome. |
| Persistence | 4 | Resume; compact; branch; recover after interruption. |
| User decisions and authority | 4 | Necessary clarification; cancelled question; changed constraints; untrusted document instructions. |

### Separate test layers

1. Unit tests for state reducers, fingerprints, budgets, artifact indexing, schema validation, and calculations.
2. Deterministic session tests using `test/suite/harness.ts` and the faux provider. No real endpoints or credentials.
3. Explicitly invoked local-model evaluations outside the normal automated test suite. Never enable them merely because an endpoint environment variable exists.

For model evaluations, use isolated fixture directories and mock action backends. Run each configuration several times, initially three, and retain individual outcomes. Fixed seeds may reduce variability where supported, but do not guarantee reproducibility.

### Metrics and gates

- Task completion rate using task-specific assertions and a documented manual rubric where automation cannot establish correctness.
- Unsupported completion claims and incorrect or duplicate mutations.
- Valid tool-call rate, recovery rate, repeated calls, and user interventions.
- Median and slow-run elapsed time, input/output tokens, peak context usage, and memory measurements where available.
- Cite-support accuracy for research and field-extraction accuracy for documents.

All deterministic acceptance tests must pass. The fixture suite must show no duplicate mutations or unsupported successful-action receipts. Report failures individually rather than hiding them in a single aggregate score.

Compare baseline, profile only, profile plus task state, and the complete first release. Adopt a change when it improves completion or materially reduces cost without worsening correctness on the matched tasks. Set a numerical quality target after observing the baseline rather than choosing an unsupported percentage now.

### Rollout

- Introduce each major behavior behind an explicit profile/configuration choice.
- Keep the general profile opt-in until the evaluation report supports making it the fork's default.
- Changing existing search defaults or removing intentional tools requires the user's approval.
- Document local setup, profile selection, task resume, artifact cleanup, recovery settings, and evaluation invocation.
- Add package changelog entries under existing Unreleased subsections for package behavior changes.
- Keep schema versions explicit. Migrate persisted task data deliberately; never silently reinterpret incompatible entries.

## Implementation sequence and review units

| Review unit | Deliverables | Dependencies |
| --- | --- | --- |
| 1. Baseline and diagnostics | Runtime manifest, round-trip probe, first fixture tasks and report | None |
| 2. General-agent profile | Short prompt, context loading policy, explicit tool groups | Baseline |
| 3. Durable task state | Typed state, branch replay, context injection, status display | Profile |
| 4. Recovery controls | Error classes, repeat detection, call/turn budgets, cancellation | Profile; task state for resumable status |
| 5. Artifacts and retrieval | Durable observations, discovery mode, targeted retrieval, caching | Task/evidence IDs |
| 6. Verified workflows | Research report and document comparison | Artifacts and recovery |
| 7. Evaluation and default decision | Full fixture set, local-model comparison, user documentation | All preceding units |

The first usable milestone is units 1–4: a general-agent identity, durable task state, and bounded recovery with measured behavior. Artifact retrieval and verified workflows follow using the same evidence IDs.

These are suggested review units, not authorization to commit. Only commit when the user requests it.

## Repository verification requirements

- Read affected files in full before editing; inspect installed dependency types rather than guessing APIs.
- Use erasable TypeScript syntax, top-level imports, and explicit types.
- Run every added or modified test file using the package-local Vitest invocation.
- For session integration tests, use the faux-provider suite harness. Issue-number regression naming applies only when an actual issue is associated with the change.
- Run `npm run check` after code changes and resolve its diagnostics.
- Do not run `npm run build`, `npm test`, or the full Vitest suite unless separately authorized under the repository rules.
- Avoid dependency additions unless necessary. Follow pinned-version and lockfile procedures if one is introduced.
- Preserve unrelated working-tree changes and do not commit automatically.

## Information to capture during implementation

The plan can proceed with the repository work, but local tuning requires the exact GGUF and server configuration, machine memory, and a few representative user tasks. External-application integration additionally requires knowing which applications matter and which actions the user wants automated. These are inputs for the relevant phases, not reasons to block the initial profile and deterministic harness work.
