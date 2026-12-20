# Small model trials on Apple silicon

18 December 2026 · Ling 3.0 Tiny Q4 and Sharp Spark X2.6 4B Q6

These local trials test whether a small model can finish a user request, leave the right files behind and produce a useful answer in time. Each change ran against the normal desktop configuration on matched inputs. The desktop defaults remain unchanged.

## What to try first

- **For mixed reasoning and file tasks**, test the [direct instructions](../bench/variants/direct.md) with Sharp Spark. They produced three more strict passes over 40 hard cases. Ling gained no passes overall and lost both user-choice cases and both interrupted saves.
- **For work with files**, check whether the requested data, formulas and formats survived the save. A model can produce a valid file with the wrong contents. Inspect the [writer guide](../bench/variants/native.md) results below before applying it to another model.
- **For questions about a folder**, offer read-only access when the user wants to prevent changes. Keep file search available. Removing tools did little for overall performance.
- **For the agent loop**, prioritize a fresh read after an interrupted change, then test one correction for plain-text tool requests. The two models failed in different ways.

## Matched results

Each arrow goes from the default setup to the change being tested. Each pass requires every check. A gain or loss counts the same task switching from fail to pass or vice versa. Paired time is the median change in seconds among tasks that passed on both sides, with the number of such pairs in parentheses. Negative is faster. A dash means there were no shared passes.

The two seed pairs vary both the files and the sampling seed. They use the same task families.

| Experiment | Model | First seed | Second seed | Total per side | Gained / lost | Paired time (n) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Direct instructions, hard | Ling | 5 → 4 | 8 → 9 | 13 → 13 of 40 | 5 / 5 | -2.2s (8) |
| Direct instructions, hard | Sharp Spark | 13 → 14 | 14 → 16 | 27 → 30 of 40 | 5 / 2 | -1.4s (25) |
| Relative folder, hard | Ling | 6 → 7 | 8 → 6 | 14 → 13 of 40 | 5 / 6 | -2.3s (8) |
| Relative folder, hard | Sharp Spark | 14 → 15 | 14 → 13 | 28 → 28 of 40 | 4 / 4 | -0.9s (24) |
| Read-only tools | Ling | 4 → 4 | 4 → 4 | 8 → 8 of 20 | 1 / 1 | +1.2s (7) |
| Read-only tools | Sharp Spark | 10 → 8 | 7 → 7 | 17 → 15 of 20 | 0 / 2 | +1.0s (15) |
| Read-only without find | Ling | 4 → 5 | 4 → 4 | 8 → 9 of 20 | 1 / 0 | +3.4s (8) |
| Read-only without find | Sharp Spark | 10 → 8 | 7 → 9 | 17 → 17 of 20 | 2 / 2 | +0.4s (15) |
| Direct instructions, exports | Ling | 1 → 1 | 2 → 1 | 3 → 2 of 12 | 2 / 3 | — |
| Direct instructions, exports | Sharp Spark | 4 → 4 | 4 → 4 | 8 → 8 of 12 | 0 / 0 | -8.0s (8) |
| Writer guide, exports | Ling | 1 → 2 | 2 → 1 | 3 → 3 of 12 | 3 / 3 | — |
| Writer guide, exports | Sharp Spark | 4 → 4 | 4 → 6 | 8 → 10 of 12 | 2 / 0 | -10.2s (8) |

### Time and partial credit

A task can meet many checks and still fail, including by timing out. The 30-second column counts complete successes within that time. Time per pass divides **all** task time, including failures, by the number of successes. This penalizes fast failures and expensive retries. The per-task limits were 120 seconds for hard tasks and 150 seconds for exports.

| Experiment | Model | Checks met | Passes in 30s | Time per pass | Timeouts |
| --- | --- | ---: | ---: | ---: | ---: |
| Direct instructions, hard | Ling | 144 → 129 of 192 | 10 → 10 | 99.0s → 100.0s | 0 → 1 |
| Direct instructions, hard | Sharp Spark | 173 → 177 of 192 | 17 → 22 | 53.2s → 43.5s | 2 → 3 |
| Relative folder, hard | Ling | 145 → 145 of 192 | 11 → 11 | 83.4s → 75.6s | 0 → 2 |
| Relative folder, hard | Sharp Spark | 174 → 174 of 192 | 18 → 20 | 43.5s → 48.7s | 1 → 5 |
| Read-only tools | Ling | 60 → 62 of 76 | 7 → 8 | 63.1s → 103.5s | 0 → 2 |
| Read-only tools | Sharp Spark | 73 → 71 of 76 | 10 → 8 | 35.9s → 48.4s | 1 → 1 |
| Read-only without find | Ling | 60 → 64 of 76 | 7 → 8 | 63.1s → 66.4s | 0 → 1 |
| Read-only without find | Sharp Spark | 73 → 73 of 76 | 10 → 10 | 35.9s → 44.9s | 1 → 1 |
| Direct instructions, exports | Ling | 45 → 45 of 156 | 2 → 1 | 350.1s → 584.3s | 3 → 6 |
| Direct instructions, exports | Sharp Spark | 145 → 128 of 156 | 2 → 2 | 100.6s → 103.5s | 1 → 2 |
| Writer guide, exports | Ling | 45 → 40 of 156 | 2 → 2 | 350.1s → 280.1s | 3 → 3 |
| Writer guide, exports | Sharp Spark | 145 → 153 of 156 | 2 → 5 | 100.6s → 61.5s | 1 → 0 |

## What changed

### Extra instructions

[Direct instructions](../bench/variants/direct.md) add reminders about file paths, consent, tool use and answer format to the normal prompt. Sharp Spark gained five passes and lost two on the hard suite. It solved 22 tasks within 30 seconds, up from 17. Median time fell 1.4 seconds on the 25 attempts that succeeded both ways. One input exposed a regression on quoted instructions and another exposed one on a follow-up that relies on earlier evidence.

Ling gained five passes and lost five. The unchanged total masks two clear regressions. With the baseline it passed both variants of the interrupted-save and user-choice tasks. With the added instructions it failed all four. Repeated calls rose from 19 to 30 and checks met fell from 144 to 129. Extra prose surrounding otherwise correct JSON was the only failure in four baseline attempts and one candidate attempt. Formatting alone cannot account for the other misses.

### Working folder in the prompt

`--relative-cwd` changes one line in the system prompt to show `.` as the current folder. The tools still run in the same directory with the same permissions. The first seed gave each model one extra pass. On the second seed Ling lost two passes and Sharp Spark lost one. Keep the full path by default.

Ling made 22 fewer tool calls. Failed or declined calls dropped from 33 to 20, yet Ling lost both interrupted-save cases. Sharp Spark solved both supplier quotes but timed out on both effective-date comparisons. Its median task time fell from 20.6 to 18.6 seconds while timeouts rose from one to five. Its time per pass increased from 43.5 to 48.7 seconds.

### Read-only tools

The ten selected tasks requested answers in chat. These tool options apply to the benchmark runner. With the full tool set, Ling created unrequested JSON files in four of 20 attempts, including lookups and arithmetic. Removing `write` and `delete` prevented these changes. Its pass count stayed at eight. It gained one agreement comparison and lost a ledger calculation. Sharp Spark lost two passes, on a quoted instruction and a workbook lookup.

A narrower variant also removed `find`. It retained `read`, `grep`, `ls`, `calculate` and `ask`. Ling gained one pass but took 3.4 seconds longer on the median of eight shared successes. Sharp Spark lost two passes on the first seed and gained two on the second. It spent 44.9 seconds per pass, up from 35.9 seconds.

The benefit of read-only mode was predictable file behavior. Keep file lookup available if adding a read-only mode to the desktop. These trials give little reason to narrow the general tool set for speed.

### Native documents

The [writer guide](../bench/variants/native.md) explains how the existing `write` tool converts Markdown and CSV into native documents. It includes no task answers. Sharp Spark passed four of six tasks on the first seed with or without the guide, then improved from four to six on the second seed. Both additional passes were spreadsheets. The guide preserved the original eight passes and cut their paired median time by 10.2 seconds.

The independent reader found 98 of 108 requested document properties correct for Sharp Spark by default and 106 of 108 with the guide. Both remaining misses were dollar formats on the first workbook. The other lost check was on a different task. The first message needed to be exactly `READY` before the user revised the sheet name. That workbook passed every document check.

The same guide shifted which files Ling could deliver. It passed both PDF balance tasks, but no attempt passed with both the stock and guided prompt. Its lower median duration therefore gives no evidence that it finished the same work faster. The general direct instructions gave Ling two passes instead of three, while Sharp Spark kept eight passes but met fewer checks. Keep document guidance separate from general chat instructions.

### Sensitivity to document extraction

The two hard-suite experiments each ran the default setup. For both models, 39 of 40 final replies matched exactly across those controls. Only the first seed's scanned invoice changed. Both models failed initially, then passed. The first reads took 21.6 seconds for Ling and 20.6 seconds for Sharp Spark, close to the reader's OCR timeout. Those logs cannot establish whether OCR failed. The bundled reader later recovered the correct approval and variance from all five test PDFs.

The scores include every invoice attempt. As a sensitivity check, excluding it from both seeds of the direct instructions trial leaves Ling at 12 of 38 on both sides and Sharp Spark at 26 versus 28 of 38. The runner now records whether each successful read had an extraction note, so a future comparison can flag partial reads without changing the grade.

## Repeating everyday tasks

Ling ran the same 14 office tasks three times with normal sampling. It passed 11, 13 and 13 tasks for **37 of 42 attempts** and 137 of 147 checks. The median took 11.5 seconds and the 90th percentile took 42.4 seconds. No attempt timed out.

Eleven tasks passed every time. The basic comparison and table lookup each failed once. Comparing two attached policies failed all three times. The model used the years as column headings even though the user had asked for the full filenames. For this failure, a check of the requested table headers would have helped more than another file lookup.

Use the everyday suite as a quick regression check. The generated tasks ask for additional evidence, exact output formats and recovery steps, so these results and the hard-suite pass rates measure different work.

## Agent loop changes worth testing next

1. **Keep the last confirmed file state across an interruption.** Sharp Spark answered `REVISED` on both baseline recovery tasks without reading the file again after the interrupted write. Persist the requested path, the last verified receipt and whether a change was denied or interrupted. When asked for the current contents after an interruption, require a fresh read. Never retry a declined change automatically.
2. **Detect tool requests that arrive as plain text.** Ling printed tool tags in 19 of 40 baseline hard attempts. Three ended with only tool syntax and no readable answer. The desktop now explains this case. At the model boundary, test a single correction with the available tool names and argument types. Never execute text from a reply. Any corrected call must go through normal validation, permissions, approval and step limits.
3. **Return short, actionable errors.** Ling repeated calls in eight baseline hard attempts, which together took 401 seconds. Two of those attempts still passed. Preserve useful retries after a changed input or new evidence. For a repeated failure with identical arguments, return the earlier result and the missing requirement instead of repeating the work.
4. **Check a draft against the requested output.** For a strict JSON response, validate the schema and allow one tool-free formatting correction when the only issue is surrounding prose. For native files, verify the destination, worksheet names, types, formulas and number formats against the request. Show any mismatch separately from the save receipt. Do not silently rewrite files to fix it.

Test one change at a time. For recovery, pair `interrupt-reopen` with `declined-write` and `choice` to catch automatic retries or skipped decisions. For correction, track strict passes, total time per pass and unexpected file changes on new seeds. Repeat the full suites before changing desktop behavior. These observations identify failures worth targeting and cannot predict how many a change will prevent.

## How to reproduce the trials

The machine ran macOS on Apple silicon with 16 GiB of memory. Both models used a 65,536-token context and llama.cpp build `b12110`. The runs used the catalog weights for Ling 3.0 Tiny Q4 (`a21f71777920`) and Sharp Spark X2.6 4B Q6 (`66cba01df2e2`). The values in parentheses are the first 12 characters of each SHA-256 digest.

The 21 reports cover 554 attempts across 42 everyday cases, 320 full hard-suite cases, 120 cases in the answer-only subset and 72 native exports. Two tool comparisons share controls, as do the first two export comparisons. The totals count each recorded attempt once.

Each attempt started in a new chat with synthetic files. All trials ran locally with web access off. The generated suites were `hard-v3` and `exports-v3` with scoring version 4. A pass requires every check, including any required tools, decisions and limits on which files changed. Reopening an Office file checks what the model actually wrote. A successful save alone cannot establish that the contents answer the request.

Pairs share a fixture seed, sampling seed, workspace path, task list and per-task deadline. The main comparisons reversed the order on the next seed. The read-only follow-up with `find` was an exception. It reused the earlier controls and ran after both baselines, so treat its timing as exploratory. The second seed changes values, locations and document contents within the same task families. It tests sensitivity to those changes. Results on unrelated tasks could differ. The ten tasks for the reduced tool set also appear in the full suite.

The first hard-suite candidate resumed from six completed attempts after a restart. The runner kept those scores and restarted the interrupted task. This analysis excludes an earlier run whose temporary runtime disappeared. The runner now stops at the last graded checkpoint in that case. The working folder trial added the folder flag. It used fresh controls on the same build as its candidate. Read small timing differences cautiously. Model cache state, local load and run order can affect them.

### Commands

Install the dependencies and bundle the runtime as described in the [benchmark guide](../bench/README.md). Run each command from the project root with both models installed. Choose a new output directory on subsequent runs. The examples use a shell variable for the model IDs.

```sh
models=ling-3.0-tiny-q4,sharp-spark-x2.6-4b-q6

npm run bench:trial -- --hard --models "$models" --seeds 203:11,421:29 --workspace-key inhouse-strict --timeout 120 --instructions bench/variants/direct.md --label direct --out bench/hard/results/direct-trial

npm run bench:trial -- --hard --models "$models" --seeds 203:11,421:29 --workspace-key inhouse-strict --timeout 120 --relative-cwd --label relative-cwd --out bench/hard/results/folder-trial

answers=amendment-delta,ledger,balances,quote,deep-retrieval,missing-field,multilingual,quoted-instructions,mixed-invoice,workbook
npm run bench:trial -- --hard --models "$models" --tasks "$answers" --seeds 319:23,683:37 --workspace-key inhouse-focused --timeout 120 --tools read,grep,ls,calculate,ask --label focused --out bench/hard/results/tools-trial
npm run bench:trial -- --hard --models "$models" --tasks "$answers" --seeds 319:23,683:37 --workspace-key inhouse-focused --timeout 120 --tools read,grep,find,ls,calculate,ask --label read-only --out bench/hard/results/read-only-trial

npm run bench:trial -- --exports --models "$models" --seeds 203:11,421:29 --workspace-key inhouse-delivery --timeout 150 --instructions bench/variants/direct.md --label direct --out bench/exports/results/direct-trial

npm run bench:trial -- --exports --models "$models" --seeds 203:11,421:29 --workspace-key inhouse-delivery --timeout 150 --instructions bench/variants/native.md --label native --out bench/exports/results/native-trial

npm run bench -- --models ling-3.0-tiny-q4 --runs 3 --label office-repeat
```

Open `comparison.html` inside each trial directory. Select a time limit for the success curve, then use the task filters and expand individual rows to inspect failures. The current runner reproduces the settings with a new control for each invocation. It will record its own build fingerprint. Keep both sides on the same build, preserve the JSON files, and repeat with further seeds before promoting a setting.
