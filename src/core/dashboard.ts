/** Offline paired benchmark report. Do not embed raw replies, tool arguments or reasoning in HTML. */
import { type compare, type Experiment, settings, toolErrors } from "./comparison.ts";
import { workload } from "./report.ts";

type Comparison = ReturnType<typeof compare>[number];
type Scores = Comparison["before"];
const html = (value: unknown) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const sec = (n?: number) => n === undefined ? "—" : `${n.toFixed(1)}s`;
const delta = (n?: number) => n === undefined ? "—" : `${n > 0 ? "+" : ""}${sec(n)}`;

function metrics(label: string, n: number, scores: Scores) {
	const bar = (value: number, max: number) => `<div class="bar"><meter aria-hidden="true" min="0" max="${max}" value="${value}"></meter><b>${value}/${max}</b></div>`;
	return `<article><h3>${html(label)}</h3>
		Strict passes ${bar(scores.passed, n)}
		Checks met ${bar(scores.met, scores.checks)}
		<dl>${[
			["Median time", sec(scores.seconds)], ["90th percentile", sec(scores.p90)], ["Timeouts", scores.timeouts],
			["Time per pass", sec(scores.secondsPerPass)], ["Time spent on failures", sec(scores.failedSeconds)],
			["Median first answer", sec(scores.firstWord)], ["Median model turns", scores.turns ?? "—"],
			["Tool calls", scores.calls], ["Failed or declined", scores.errors], ["Repeated", scores.repeats],
			...(scores.readsWithNotes === undefined ? [] : [["Reads with extraction notes", scores.readsWithNotes]]),
			["Raw tool tags in responses", scores.rawToolTags], ["Extra text around correct JSON only", scores.formatOnly],
			["File change mismatches", scores.fileMismatches], ["Length cutoffs", scores.cuts],
			["Median input / output tokens", `${scores.input ?? "—"} / ${scores.output ?? "—"}`],
		].map(([key, value]) => `<dt>${key}</dt><dd>${html(value)}</dd>`).join("")}</dl>
	</article>`;
}

/** Draw the observed step functions without interpolating successes between deadlines. */
function latencyChart(model: Comparison, limit: number) {
	const start = Math.min(limit, 30);
	const initial = model.byDeadline.find((point) => point.seconds === start);
	if (!initial) return "";
	const x = (seconds: number) => 1000 * seconds / limit;
	const y = (count: number) => 140 - 140 * count / model.n;
	const path = (side: "before" | "after") => `M0 140${model.byDeadline
		.map((point) => `H${x(point.seconds).toFixed(3)}V${y(point[side]).toFixed(3)}`).join("")}`;
	return `<figure class="curve" data-points="${html(JSON.stringify(model.byDeadline))}">
		<figcaption><strong>Strict passes within <span class="deadline">${start}</span>s</strong>
			<span class="baseline">Baseline <b>${initial.before}</b>/${model.n}</span>
			<span class="candidate">Candidate <b>${initial.after}</b>/${model.n}</span>
		</figcaption>
		<div class="plot">
			<div class="axis"><span>${model.n}</span><span>0</span></div>
			<svg viewBox="0 0 1000 140" preserveAspectRatio="none" aria-label="Cumulative strict passes by elapsed seconds" role="img">
				<path d="M0 0H1000M0 70H1000M0 140H1000" stroke="var(--line)" stroke-width="1" />
				<path class="candidate" d="${path("after")}" />
				<path class="baseline" d="${path("before")}" stroke-dasharray="6 4" />
				<line x1="${x(start)}" x2="${x(start)}" y1="0" y2="140" />
			</svg>
			<input hidden type="range" min="0" max="${limit}" value="${start}" aria-label="Time allowed per task in seconds">
			<div class="ticks"><span>0s</span><span>${limit}s</span></div>
		</div>
	</figure>`;
}

function seedTable(model: Comparison) {
	if (!model.bySeed.length) return "";
	return `<div class="scroll"><table><caption>Strict passes for each fixture and sampling seed</caption>
		<thead><tr><th>Seeds</th><th>Baseline</th><th>Candidate</th><th>Gained</th><th>Lost</th><th>Both passed</th><th>Paired time Δ</th></tr></thead>
		<tbody>${model.bySeed.map((sample) => `<tr><th scope="row">${html(sample.label)}</th>
			<td>${sample.before.passed}/${sample.n}</td><td>${sample.after.passed}/${sample.n}</td>
			<td class="won">${sample.wins}</td><td class="lost">${sample.losses}</td>
			<td>${sample.bothPassed}</td><td>${delta(sample.successDeltaSeconds)}</td></tr>`).join("")}</tbody>
	</table></div>`;
}

function taskRows(model: Comparison) {
	return model.byTask.map((row) => {
		const issues = [row.missed.before, row.missed.after].map((missed, i) => {
			const notes = (i === 0 ? row.before : row.after).readsWithNotes;
			if (!missed.length && !notes) return "";
			const label = `<p>${i === 0 ? "Baseline" : "Candidate"}${notes ? ` · ${notes} read${notes === 1 ? "" : "s"} with extraction notes` : ""}</p>`;
			if (!missed.length) return label;
			return `${label}<ul>${missed.map((attempt) => {
				return `<li>${attempt.seed ? `${html(attempt.seed)} · ` : ""}Run ${attempt.run} · ${attempt.reasons.map(html).join(" · ")}</li>`;
			}).join("")}</ul>`;
		}).join("");
		const flags = [
			row.losses && "lost", row.wins && "won", !row.after.passed && "unsolved",
			row.after.fileMismatches && "files", row.after.timeouts && "timeout",
			row.after.formatOnly && "format", row.after.rawToolTags && "tags", row.after.repeats && "repeats",
			row.after.errorKinds.missing && "missing", row.after.errorKinds.budget && "budget",
			(row.before.readsWithNotes || row.after.readsWithNotes) && "extraction",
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
	const errors = toolErrors(model);
	return `<section>
	<h2>${html(model.id)}</h2>
	<p>${model.n} paired attempt${model.n === 1 ? "" : "s"} · ${model.wins} gained · ${model.losses} lost · ${model.bothPassed} passed both${model.bothPassed ? ` · ${delta(model.successDeltaSeconds)} median change for shared successes` : ""}</p>
	${latencyChart(model, before.timeoutSeconds)}
	<div class="metrics">${metrics(`Baseline · ${before.label}`, model.n, model.before)}${metrics(`Candidate · ${after.label}`, model.n, model.after)}</div>
	<p class="note">Time per pass divides total task time, including failures, by strict passes. Format-only failures still count as failures.</p>
	${errors.length ? `<details class="errors"><summary>Failed or declined tool calls by reason</summary>
		<div class="scroll"><table><caption>Counts include expected declines and stops. A task can still pass.</caption>
		<thead><tr><th>Reason</th><th>Baseline</th><th>Candidate</th></tr></thead>
		<tbody>${errors.map((row) => `<tr><th scope="row">${row.label}</th><td>${row.before}</td><td>${row.after}</td></tr>`).join("")}</tbody>
		</table></div></details>` : ""}
	${seedTable(model)}
	<div class="control" hidden>
		<label>Tasks <select>
			<option value="">All</option><option value="lost">Lost a pass</option><option value="won">Gained a pass</option>
			<option value="unsolved">Never passed in candidate</option><option value="files">Candidate file mismatch</option>
			<option value="timeout">Candidate timeout</option>
			<option value="format">Candidate JSON with extra text only</option>
			<option value="tags">Candidate raw tool tags</option><option value="repeats">Candidate repeated calls</option>
			<option value="missing">Candidate missing paths</option><option value="budget">Candidate step or repeat limit</option>${
				model.before.readsWithNotes || model.after.readsWithNotes ? '<option value="extraction">Extraction notes on either side</option>' : ""}
		</select></label>
		<span role="status"></span>
	</div>
	<div class="scroll"><table><caption>Baseline → candidate. Expand a task to inspect missed checks.</caption>
	<thead><tr><th scope="col">Task</th><th scope="col">Passes</th><th scope="col">Checks met</th><th scope="col">Median</th>
	<th scope="col">Calls</th><th scope="col">Gained</th><th scope="col">Lost</th><th scope="col">Paired time Δ</th></tr></thead>
	<tbody>${taskRows(model)}</tbody></table></div>
	<p class="note">Paired time uses runs that passed both times. Negative is faster. All other medians include failures. A file mismatch means expected content changes were missing or additional files changed.</p>
	<p class="note">Model context ${html(model.context.join(" → "))}</p></section>`;
}

export function dashboard(before: Experiment, after: Experiment, models: Comparison[]) {
	const seeds = models[0]?.bySeed ?? [];
	const fixtures = seeds.length ? `${seeds.length} seed combinations` : before.seed === undefined ? "Fixed fixtures" : `Seed ${html(before.seed)}`;
	const config = (name: string, exp: Experiment) => `<p>${name} · ${html(exp.label)} · <code>${html(exp.harnessHash.slice(0, 12))}</code></p>
		<code>${html(JSON.stringify(settings(exp, !!seeds.length)))}</code>`;
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
	<title>Inhouse · ${html(before.suite)} · ${html(before.label)} → ${html(after.label)}</title>
	<style>
	:root{color-scheme:light dark;--line:light-dark(#d9dfe6,#3d4855);--muted:light-dark(#4a5868,#b5c0d1);--good:light-dark(#08705c,#7cdcc5);--bad:light-dark(#ac371e,#ff957f)}
	body{max-width:1100px;margin:2rem auto;padding:0 1rem;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
	h1,h2,h3,p{margin:.5rem 0} h2{font-size:1.35rem}h3{font-size:1rem;margin:0 0 1rem}
	section{border-top:1px solid var(--line);margin:2rem 0;padding-top:1rem}
	.curve{margin:1.25rem 0}.curve figcaption,.ticks{display:flex;flex-wrap:wrap;align-items:baseline;gap:.4rem 1.25rem}
	.curve strong{margin-right:auto}.curve .baseline{color:light-dark(#375da4,#91bcff)}.curve .candidate{color:var(--good)}
	.errors{margin:1rem 0}.control{margin-top:1.25rem}
	@media(max-width:620px){.curve strong{flex-basis:100%}.curve figcaption{column-gap:.85rem}}
	.curve figcaption>span:before{display:inline-block;content:"";width:1.6rem;vertical-align:middle;margin-right:.4rem;border-top:3px solid}
	.curve figcaption .baseline:before{border-top-style:dashed}
	.plot{display:grid;grid-template-columns:2.3rem minmax(0,1fr);margin:1rem 0 .5rem;gap:3px .75rem}
	.axis,.ticks{display:flex;justify-content:space-between;color:var(--muted);font-size:.82rem}
	.axis{flex-direction:column;text-align:right;margin:-.55rem 0}
	.curve svg{overflow:visible;width:100%;height:140px;fill:none}
	.curve path,.curve line{vector-effect:non-scaling-stroke}
	.curve path[class]{stroke:currentColor;stroke-width:2.75;stroke-linejoin:round}
	.curve line{stroke:var(--muted);stroke-width:1;stroke-dasharray:3 3}
	.plot input,.ticks{grid-column:2}.plot input{width:100%;margin:0;cursor:pointer;accent-color:var(--good)}
	.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:1rem;margin:1rem 0}
	article{padding:1rem;border:1px solid var(--line);border-radius:14px}
	.bar,dl{display:grid;grid-template-columns:1fr auto;align-items:center;gap:.32rem 1rem;margin:.15rem 0 .7rem}
	meter{width:100%;height:1.25rem;accent-color:var(--good)}
	dd{margin:0;text-align:right}dt,.note,caption,.control span{color:var(--muted)}.note,caption{font-size:.9rem}
	.scroll{overflow-x:auto;margin-bottom:1rem}table{border-collapse:collapse;width:100%}
	caption{text-align:left;padding:.75rem 0}td,th{border-bottom:1px solid var(--line);text-align:right;vertical-align:top;padding:.6rem .45rem;white-space:nowrap}
	th:first-child{min-width:12rem;max-width:19rem;white-space:normal;text-align:left}
	td.won{color:var(--good)}td.lost{color:var(--bad)}
	summary,select{cursor:pointer}select{font:inherit;max-width:100%;padding:.35rem;margin-right:.5rem}
	details p,li{font-weight:400;font-size:.9rem}ul{margin:.4rem 0;padding-left:1.25rem}
	@media print{.control{display:none}.scroll{overflow:visible}table{font-size:10px}th,td{padding:.2rem}}
	</style></head><body>
	<h1>${html(before.suite)} · ${html(before.label)} → ${html(after.label)}</h1>
	<p>${workload(before)} · ${fixtures} · ${html(before.timeoutSeconds)}s per task</p>
	<p>${html(before.platform)} · ${html(before.arch)} · ${html(before.memoryGiB)} GiB · ${html(before.engine)} · Scoring v${html(before.scoringVersion ?? 1)}</p>
	${models[0]?.notes.map((note) => `<p class="note">${html(note)}</p>`).join("") ?? ""}
	<details><summary>Configuration and fingerprints</summary>
		${config("Baseline", before)}${config("Candidate", after)}
		${seeds.length ? seeds.map((s) => `<p>${html(s.label)} · ${html(s.baseline)} → ${html(s.candidate)} · <code>${html(s.suiteHash)}</code></p>`).join("") :
			`<p>Fixtures · <code>${html(before.suiteHash)}</code></p>`}
	</details>
	${models.map((model) => section(before, after, model)).join("")}
	<script>
	for (const section of document.querySelectorAll("section")) {
		const chart = section.querySelector(".curve");
		const points = JSON.parse(chart.dataset.points);
		const slider = chart.querySelector("input");
		function showDeadline() {
			const seconds = Number(slider.value);
			const point = points.findLast((row) => row.seconds <= seconds);
			chart.querySelector(".deadline").textContent = seconds;
			chart.querySelector(".baseline b").textContent = point.before;
			chart.querySelector(".candidate b").textContent = point.after;
			const x = String(seconds / Number(slider.max) * 1000);
			for (const attr of ["x1", "x2"]) chart.querySelector("line").setAttribute(attr, x);
			slider.setAttribute("aria-valuetext", seconds + " seconds, baseline " + point.before + ", candidate " + point.after + " passed");
		}
		slider.addEventListener("input", showDeadline);
		showDeadline();
		slider.hidden = false;
		const control = section.querySelector(".control");
		const select = control.querySelector("select");
		const rows = section.querySelectorAll("tr[data-flags]");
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
