# Benchmark

A set of everyday office tasks, run against the catalog's models through the same supervisor, agent, tools and guard the app uses. Each task is checked automatically and timed.

```
npm run bench                                   # every model this Mac is offered, one run
npm run bench -- --runs 3                       # small models vary; three runs say more
npm run bench -- --models ling-3.0-tiny-q4      # catalog ids, comma-separated
npm run bench -- --tasks spreadsheet,compare    # only some tasks
npm run bench -- --collection documents --tasks compare,compare-attached
npm run bench -- --suite path/to/another-suite  # a folder with its own tasks.json and workspace/
```

A model that is not on disk is skipped; nothing is downloaded. Quit Inhouse first: a second model in memory slows both.

The report is printed and saved to `bench/results/<time>.md`, with every reply in the `.json` beside it. The folder is not committed.

## What is measured

- **Tasks passed**: a task passes when all of its checks do. **Checks met** gives partial credit.
- **Time per task**: from sending the message to the end of the reply, tool calls included.
- **Wait for the first word**: until the answer starts to appear. For a model that thinks first, the thinking is in here.
- **Tokens written per second**: everything the model wrote, thinking included, over the whole time.
- **Tool calls**: how many calls the model used per task and how many failed or were refused.

## The tasks

`workspace/` is a small office folder: meeting notes, two contracts, two versions of a policy, a sales spreadsheet, three invoices, four reports, a roster and a long handbook. Every task starts in a new chat with a fresh copy of it, with web search off. Confirmations (deleting, replacing a file) are answered "yes"; a question from the assistant gets no answer.

`tasks.json` lists the tasks. Each has an `id`, a `title`, a `prompt`, optionally `attach` (files in the workspace to attach) and `checks`:

| Check | Passes when |
| --- | --- |
| `{ "reply": "pattern" }` | the final answer matches |
| `{ "replyLacks": "pattern" }` | the final answer does not match |
| `{ "tool": "read" }` | that tool was used successfully (a pattern, so `"read\|grep"` works) |
| `{ "maxWords": 200 }` | the final answer is no longer than that |
| `{ "file": "a.md", "matches": "pattern" }` | the file exists in the workspace and matches |
| `{ "exists": "a.md" }` / `{ "gone": "a.md" }` | the file is, or is no longer, in the workspace |

Patterns are regular expressions and ignore case. The final answer is the text after the last tool call. `modified` at the top of the file sets files' modification times, for tasks about which file is newest.

To add a task, add any files it needs to `workspace/` and an entry to `tasks.json`. Checks should accept every correct way of writing the answer ("21 April", "April 21st") and nothing else; a check that a wrong answer can pass, or a right one fail, is worse than no check.

## Limits

The checks look for facts in the answer, so a clumsy but correct answer can pass. The attached comparison also checks for both source names and a line reference. Review the saved replies to check that individual citations support the claims. This is a small sample, and `--runs` helps account for variation between model replies.
