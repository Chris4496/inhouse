/** Offline paired benchmark report. Do not embed raw replies, tool arguments or reasoning in HTML. */
import { type compare, environmentNotes, type Experiment } from "./comparison.ts";
import { explainJson } from "./json-check.ts";

type Comparison = ReturnType<typeof compare>[number];
type Scores = Comparison["before"];
const html = (value: unknown) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const sec = (n?: number) => n === undefined ? "—" : `${n.toFixed(1)}s`;
const delta = (n?: number) => n === undefined ? "—" : `${n > 0 ? "+" : ""}${sec(n)}`;

function metrics(label: string, n: number, scores: Scores) {
	const bar = (value: number, max: number) => `<div class="bar"><meter min="0" max="${max}" value="${value}"></meter><b>${value}/${max}</b></div>`;
	return `<article><h3>${html(label)}</h3>
		Strict passes ${bar(scores.passed, n)}
		Checks met ${bar(scores.met, scores.checks)}
		<dl>${[
			["Median time", sec(scores.seconds)], ["90th percentile", sec(scores.p90)], ["Timeouts", scores.timeouts],
			["Median first answer", sec(scores.firstWord)], ["Median model turns", scores.turns ?? "—"],
			["Tool calls", scores.calls], ["Failed or declined", scores.errors], ["Repeated", scores.repeats],
			["File change mismatches", scores.fileMismatches], ["Length cutoffs", scores.cuts],
			["Median input / output tokens", `${scores.input ?? "—"} / ${scores.output ?? "—"}`],
		].map(([key, value]) => `<dt>${key}</dt><dd>${html(value)}</dd>`).join("")}</dl>
	</article>`;
}

function taskRows(before: Experiment, after: Experiment, model: Comparison) {
	const samples = [before, after].map((exp) => exp.results.find((m) => m.id === model.id)?.outcomes ?? []);
	return model.byTask.map((row) => {
		const issues = samples.map((items, i) => {
			const missed = items.filter((item) => item.task === row.task && !item.passed);
			if (!missed.length) return "";
			return `<p>${i === 0 ? "Baseline" : "Candidate"}</p><ul>${missed.map((attempt) => {
				const reasons = [...attempt.failed, ...(attempt.jsonIssues ?? []).map(explainJson)];
				return `<li>Run ${attempt.run} · ${reasons.map(html).join(" · ")}</li>`;
			}).join("")}</ul>`;
		}).join("");
		const flags = [
			row.losses && "lost", row.wins && "won", !row.after.passed && "unsolved",
			row.after.fileMismatches && "files", row.after.timeouts && "timeout",
		].filter(Boolean).join(" ");
		const pair = (a: number | string, b: number | string) => `<td>${html(a)} → ${html(b)}</td>`;
		return `<tr data-flags="${flags}">
			<th scope="row">${issues ? `<details><summary>${html(row.task)}</summary>${issues}</details>` : html(row.task)}</th>
			${pair(row.before.passed, row.after.passed)}
			${pair(row.before.met, row.after.met)}
			${pair(sec(row.before.seconds), sec(row.after.seconds))}
			${pair(row.before.calls, row.after.calls)}
			<td class="won">${row.wins}</td><td class="lost">${row.losses}</td><td>${delta(row.successDeltaSeconds)}</td>
		</tr>`;
	}).join("");
}

function section(before: Experiment, after: Experiment, model: Comparison) {
	return `<section>
	<h2>${html(model.id)}</h2>
	<p>${model.n} paired attempts · ${model.wins} gained · ${model.losses} lost · ${model.bothPassed} passed both · ${delta(model.successDeltaSeconds)} median change for shared successes</p>
	<div class="metrics">${metrics(`Baseline · ${before.label}`, model.n, model.before)}${metrics(`Candidate · ${after.label}`, model.n, model.after)}</div>
	<div class="control" hidden>
		<label>Tasks <select>
			<option value="">All</option><option value="lost">Lost a pass</option><option value="won">Gained a pass</option>
			<option value="unsolved">Never passed in candidate</option><option value="files">Candidate file mismatch</option>
			<option value="timeout">Candidate timeout</option>
		</select></label>
		<span role="status"></span>
	</div>
	<div class="scroll"><table><caption>Baseline → candidate. Expand a task to inspect missed checks.</caption>
	<thead><tr><th scope="col">Task</th><th scope="col">Passes</th><th scope="col">Checks met</th><th scope="col">Median</th>
	<th scope="col">Calls</th><th scope="col">Gained</th><th scope="col">Lost</th><th scope="col">Paired time Δ</th></tr></thead>
	<tbody>${taskRows(before, after, model)}</tbody></table></div>
	<p class="note">Paired time uses runs that passed both times. Negative is faster. All other medians include failures. A file mismatch means expected content changes were missing or additional files changed.</p>
	<p class="note">Model context ${html(model.context.join(" → "))}</p></section>`;
}

export function dashboard(before: Experiment, after: Experiment, models: Comparison[]) {
	const config = (name: string, exp: Experiment) => `<p>${name} · ${html(exp.label)} · <code>${html(exp.harnessHash.slice(0, 12))}</code></p>
		<code>${html(JSON.stringify(exp.tuning ?? { thinking: "default" }))}</code>`;
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
	<title>Inhouse · ${html(before.suite)} · ${html(before.label)} → ${html(after.label)}</title>
	<style>
	:root{color-scheme:light dark;--line:light-dark(#d9dfe6,#3d4855);--muted:light-dark(#4a5868,#b5c0d1);--good:light-dark(#08705c,#7cdcc5);--bad:light-dark(#ac371e,#ff957f)}
	body{max-width:1100px;margin:2rem auto;padding:0 1rem;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
	h1,h2,h3,p{margin:.5rem 0} h2{font-size:1.35rem}h3{font-size:1rem;margin:0 0 1rem}
	section{border-top:1px solid var(--line);margin:2rem 0;padding-top:1rem}
	.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:1rem;margin:1rem 0}
	article{padding:1rem;border:1px solid var(--line);border-radius:14px}
	.bar,dl{display:grid;grid-template-columns:1fr auto;align-items:center;gap:.32rem 1rem;margin:.15rem 0 .7rem}
	meter{width:100%;height:1.25rem;accent-color:var(--good)}
	dd{margin:0;text-align:right}dt,.note,caption,.control span{color:var(--muted)}.note,caption{font-size:.9rem}
	.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}
	caption{text-align:left;padding:.75rem 0}td,th{border-bottom:1px solid var(--line);text-align:right;vertical-align:top;padding:.6rem .45rem;white-space:nowrap}
	th:first-child{min-width:12rem;max-width:19rem;white-space:normal;text-align:left}
	td.won{color:var(--good)}td.lost{color:var(--bad)}
	summary,select{cursor:pointer}select{font:inherit;max-width:100%;padding:.35rem;margin-right:.5rem}
	details p,li{font-weight:400;font-size:.9rem}ul{margin:.4rem 0;padding-left:1.25rem}
	@media print{.control{display:none}.scroll{overflow:visible}table{font-size:10px}th,td{padding:.2rem}}
	</style></head><body>
	<h1>${html(before.suite)} · ${html(before.label)} → ${html(after.label)}</h1>
	<p>${before.tasks.length} tasks × ${before.runs} runs · ${before.seed === undefined ? "Fixed fixtures" : `Seed ${html(before.seed)}`} · ${html(before.timeoutSeconds)}s per task</p>
	<p>${html(before.platform)} · ${html(before.arch)} · ${html(before.memoryGiB)} GiB · ${html(before.engine)} · Scoring v${html(before.scoringVersion ?? 1)}</p>
	${environmentNotes(before, after).map((note) => `<p class="note">${html(note)}</p>`).join("")}
	<details><summary>Configuration and fingerprints</summary>
		${config("Baseline", before)}${config("Candidate", after)}<p>Fixtures · <code>${html(before.suiteHash)}</code></p>
	</details>
	${models.map((model) => section(before, after, model)).join("")}
	<script>
	for (const section of document.querySelectorAll("section")) {
		const control = section.querySelector(".control");
		const select = control.querySelector("select");
		const rows = section.querySelectorAll("tbody tr");
		function filter() {
			let count = 0;
			for (const row of rows) {
				row.hidden = !!select.value && !row.dataset.flags.split(" ").includes(select.value);
				if (!row.hidden) count++;
			}
			control.querySelector("span").textContent = count + " of " + rows.length + " tasks";
		}
		select.addEventListener("change", filter);
		filter();
		control.hidden = false;
	}
	</script></body></html>`;
}
