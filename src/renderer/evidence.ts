import { type ExtractedValue, extractedValues, type Passage, passages } from "../../agent/extensions/documents/records.ts";
import type { ToolItem } from "./state.ts";
import { webAddress } from "./web-sources.ts";

export function fileName(path: string): string {
	return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

export function toolPath(item: ToolItem, workspace: string) {
	if (item.resolvedPath) return item.resolvedPath;
	const target = item.name === "read" ? item.args.file ?? item.args.path ?? item.args.file_path : item.args.path;
	const path = typeof target === "string" ? target.replace(/^@/, "") : "";
	return workspacePath(path, workspace);
}

function workspacePath(path: string, workspace: string) {
	if (!path || /^(?:[/\\]|~(?:[/\\]|$)|[a-z]:[/\\]|https?:\/\/)/i.test(path)) return path;
	if (!workspace) return path;
	const base = workspace.replace(/[/\\]+$/, "");
	const sep = workspace.includes("\\") ? "\\" : "/";
	return `${base}${sep}${path.replace(/^\.[/\\]/, "")}`;
}

// Use the original spelling for display and file actions. These keys only compare recorded paths.
function pathKey(path: string, workspace: string): string {
	if (/^https?:\/\//i.test(path)) return path;
	const key = path.replaceAll("\\", "/").replace(/\/(?:\.\/)+/g, "/").replace(/\/+$/, "");
	return workspace.includes("\\") || /^[a-z]:\//i.test(workspace) ? key.toLowerCase() : key;
}

export function sameFile(a: string, b: string, workspace: string) {
	return pathKey(a, workspace) === pathKey(b, workspace);
}

// Tool items are immutable. A streamed reply can render many times after a large read.
const parsed = new WeakMap<ToolItem, Passage[]>();
function readRows(item: ToolItem) {
	let rows = parsed.get(item);
	if (!rows) {
		rows = passages(item.excerpt ?? "");
		parsed.set(item, rows);
	}
	return rows;
}

export interface Source {
	path: string;
	name: string;
	label?: string;
	url?: string;
	rows: Passage[];
	fields: ExtractedValue[];
	warnings: string[];
	partial?: boolean;
}

/** Older sessions mixed two kinds of pagination hints into the OCR warnings.
 * Compare ranges only within the same extraction batch. Its line numbers
 * start at one again, even when two batches include some of the same pages. */
function readNotes(steps: ToolItem[], rows: Passage[]) {
	type Batch = { start: number; end: number; total: number; ranges: [number, number, number][] };
	const issues = new Set<string>();
	const batches = new Map<string, Batch>();
	let partial = false;
	let whole = false;
	for (const step of steps) {
		const note = step.warning ?? "";
		const pages = /PDF pages (\d+)[–-](\d+) of (\d+)\.(?: Continue with page=\d+\.)?/.exec(note);
		const lines = /Excerpt only · lines (\d+)[–-](\d+) of (\d+)\./.exec(note);
		const sheet = /More spreadsheet rows available\.(?: Continue with page=\d+\.)?/.exec(note);
		const excerpts = note.includes("Excerpts only.");
		const issue = note.replace(pages?.[0] ?? "", "").replace(lines?.[0] ?? "", "")
			.replace(sheet?.[0] ?? "", "").replace("Excerpts only.", "").trim();
		if (issue) issues.add(issue);
		if (excerpts || sheet) partial = true;
		if (!pages && !lines) {
			if (!note && readRows(step).length && /\[Showing lines 1-(\d+) of \1\.\]$/.test(step.excerpt ?? "")) whole = true;
			continue;
		}
		const batchKey = pages?.[0] ?? "file";
		const batch: Batch = batches.get(batchKey) ?? {
			start: Number(pages?.[1] ?? 1), end: Number(pages?.[2] ?? 1), total: Number(pages?.[3] ?? 1), ranges: [],
		};
		batch.ranges.push(lines ? [Number(lines[1]), Number(lines[2]), Number(lines[3])] : [1, 1, 1]);
		batches.set(batchKey, batch);
	}
	let through = 0;
	let total = 0;
	for (const batch of [...batches.values()].sort((a, b) => a.start - b.start)) {
		total = Math.max(total, batch.total);
		let last = 0;
		for (const [start, end] of batch.ranges.sort((a, b) => a[0] - b[0])) {
			if (start <= last + 1) last = Math.max(last, end);
		}
		if (batch.start <= through + 1 && batch.ranges.every((range) => last >= range[2])) {
			through = Math.max(through, batch.end);
			if (batch === batches.get("file")) whole = true;
		}
	}
	if (rows.length) issues.delete("No matching passage was found.");
	return { warnings: [...issues], partial: rows.some((row) => row.fragment) || (!whole && (partial || through < total)) };
}

/** Join consecutive pieces only in the combined card. Each activity keeps its original excerpt. */
function combineRows(reads: ToolItem[]) {
	const rows: Passage[] = [];
	const pending = new Map<string, number>();
	for (const step of reads) {
		for (const row of readRows(step)) {
			if (!row.fragment) {
				rows.push(row);
				continue;
			}
			const key = JSON.stringify([row.line, row.page, row.sheet, step.args.query]);
			const index = pending.get(key);
			const prior = index !== undefined ? rows[index] : undefined;
			if (index !== undefined && prior?.fragment && prior.fragment.part + 1 === row.fragment.part) {
				const combined = { ...row, text: prior.text + row.text };
				if (!row.fragment.continues) {
					delete combined.fragment;
					pending.delete(key);
				}
				rows[index] = combined;
			} else {
				if (row.fragment.part === 1) pending.set(key, rows.length);
				rows.push(row);
			}
		}
	}
	return rows;
}

export function collectSources(tools: ToolItem[], workspace: string): Source[] {
	const byPath = new Map<string, { source: Source; reads: ToolItem[] }>();
	for (const step of tools) {
		if (step.status !== "done" || step.name !== "read" || (!step.excerpt && !step.warning)) continue;
		const path = toolPath(step, workspace);
		const web = webAddress(path);
		if (!path || (/^https?:/i.test(path) && !web)) continue;
		const rows = readRows(step);
		if (!rows.length && !step.warning) continue;
		const key = pathKey(path, workspace);
		const name = web ? web.host + (web.pathname === "/" ? "" : web.pathname) : fileName(path);
		let group = byPath.get(key);
		if (!group) {
			group = { source: { path, name, url: web?.href, rows: [], fields: [], warnings: [] }, reads: [] };
			byPath.set(key, group);
		}
		const { source, reads } = group;
		if (step.values) source.fields.push(...step.values);
		reads.push(step);
	}
	const all = [...byPath.values()].map(({ source, reads }) => {
		const rows = combineRows(reads);
		return { ...source, rows, ...readNotes(reads, rows) };
	});
	for (const source of all) {
		const peers = all.filter((other) => other.name.toLowerCase() === source.name.toLowerCase());
		if (peers.length > 1 && source.url) {
			source.label = `${source.name} (${peers.indexOf(source) + 1})`;
		} else if (peers.length > 1) {
			// Show enough of each path to distinguish two revisions with the same filename.
			const segments = source.path.split(/[/\\]/);
			for (let n = 2; n <= segments.length; n++) {
				const suffix = segments.slice(-n).join("/");
				source.label = suffix;
				if (!peers.some((other) => other !== source && other.path.split(/[/\\]/).slice(-n).join("/").toLowerCase() === suffix.toLowerCase())) break;
			}
		}
		// A later query often overlaps the opening excerpt.
		source.rows = [...new Map(source.rows.map((row) => [JSON.stringify(row), row])).values()]
			.sort((a, b) => (a.page ?? 0) - (b.page ?? 0) || a.line - b.line);
		if (source.rows.some((row, i) => conflictingLines(row, source.rows[i - 1]))) {
			source.warnings.push("Some lines changed between reads. Both versions are shown.");
		}
		source.fields = [...new Map(source.fields.map((value) => [JSON.stringify(value), value])).values()];
	}
	return all;
}

function conflictingLines(row: Passage, previous?: Passage) {
	return previous && row.line === previous.line && row.page === previous.page && row.sheet === previous.sheet && row.text !== previous.text;
}

/** Describe only the locations captured by the read tool. A search may return nonconsecutive lines. */
export function excerptLabel(source: Source) {
	const pages = new Set(source.rows.flatMap((row) => row.page ?? []));
	if (pages.size) return pages.size === 1 ? `Page ${[...pages][0]}` : `${pages.size} pages`;
	const sheets = new Set(source.rows.flatMap((row) => row.sheet ?? []));
	if (sheets.size) return sheets.size === 1 ? `Sheet · ${[...sheets][0]}` : `${sheets.size} sheets`;
	const lines = new Set(source.rows.map((row) => row.line));
	const first = source.rows[0]?.line;
	const last = source.rows.at(-1)?.line;
	if (first && last && lines.size === last - first + 1) return first === last ? `Line ${first}` : `Lines ${first}–${last}`;
	return `${lines.size} lines`;
}

export interface Reference {
	source: Source;
	row: Passage;
	/** A source card opens the whole recorded excerpt without implying a specific citation. */
	overview?: boolean;
	cell?: string;
	/** An explicit page citation covers the text on that page. Line citations stay local. */
	page?: number;
	through?: number;
}

/** Activity inspects one read. Keep the merged card's disambiguated name, but only this step's text and warnings. */
export function readReference(source: Source, step: ToolItem): Reference | undefined {
	const rows = readRows(step);
	const row = rows[0];
	if (!row) return;
	return {
		source: { ...source, rows, fields: step.values ?? [], ...readNotes([step], rows) },
		row, page: row.page, overview: row.page === undefined,
	};
}

export function fieldReference(source: Source, field: ExtractedValue): Reference | undefined {
	const row = source.rows.find((r) => r.line === field.line && r.page === field.page && r.sheet === field.sheet &&
		extractedValues([r]).some(({ key, value }) => key === field.key && value === field.value));
	if (row) return { source, row, cell: field.sheet ? field.key : undefined };
}

export function inReference(ref: Reference, row: Passage): boolean {
	if (ref.overview) return false;
	if (row === ref.row) return true;
	const n = ref.page === undefined ? row.line : row.page;
	const first = ref.page ?? ref.row.line;
	return n !== undefined && n >= first && n <= (ref.through ?? first) &&
		(ref.page !== undefined || (ref.through !== undefined && row.page === ref.row.page && row.sheet === ref.row.sheet));
}

export function sheetCells(row: Passage) {
	return row.text.split(/ \| (?=[A-Z]{1,3}\d+:)/).map((part) => {
		const match = /^(([A-Z]{1,3})\d+):\s?/.exec(part);
		return { address: match?.[1], column: match?.[2], value: part.slice(match?.[0].length ?? 0) };
	});
}

/** Copy from the same snapshot as the viewer. Don't join separated excerpts into a continuous quote. */
export function referenceText(reference: Reference) {
	const { cell, row, source } = reference;
	if (cell) return sheetCells(row).find((part) => part.address === cell)?.value ?? "";
	const rows = reference.overview ? source.rows : source.rows.filter((part) => inReference(reference, part));
	return rows.map((part, i) => {
		const prev = rows[i - 1];
		const gap = prev && part.line > prev.line + 1 ? "…\n" : "";
		const heading = (part.page && /^## Page \d+( \(OCR\))?$/.test(part.text)) || (part.sheet && part.text.startsWith("## Sheet: "));
		return gap + (heading ? part.text.slice(3) : part.text);
	}).join("\n");
}

export const references = /(?:'[^'\n]{1,31}'|[\p{L}\d_.-]+)!\$?[A-Z]{1,3}\$?[1-9]\d*|\b(?:pages?|pp?\.|lines?|L)\s*#?\d+(?:\s*[-–]\s*L?\d+)?|(?:#L|:)\d+(?:[-–]L?\d+)?\b|第\s*\d+\s*[頁页行]/giu;

/** Link a reference only if the returned evidence identifies exactly one location. */
export function locate(sources: Source[], label: string, context: string): Reference | undefined {
	const lower = context.toLowerCase().replaceAll("\\", "/");
	const mentionedName = (source: Source, name: string, atEnd = false) => {
		const target = name.toLowerCase();
		const start = lower.lastIndexOf(target);
		if (start < 0 || (atEnd && !lower.endsWith(target))) return false;
		const end = start + target.length;
		// A bare name can identify a unique read. An explicit directory must match that read too.
		if (lower[start - 1] === "/" && !source.url) {
			const folder = /[^\s"'`()<>[\],]*\/$/u.exec(lower.slice(0, start))?.[0] ?? "/";
			const cited = `${folder}${target}`.replace(/^(?:\.\/)+/, "");
			const path = source.path.replaceAll("\\", "/").toLowerCase();
			if (path !== cited && (/^(?:\/|[a-z]:\/)/.test(cited) || !path.endsWith(`/${cited}`))) return false;
		}
		return !/[\p{L}\p{N}._-]/u.test(lower[start - 1] ?? "") && !/[\p{L}\p{N}_-]/u.test(lower[end] ?? "");
	};
	const specific = sources.filter((source) => source.label && mentionedName(source, source.label));
	const mentioned = specific.length ? specific : sources.filter((source) => mentionedName(source, source.name));
	const direct = /^(:|#L)/i.test(label) ? sources.filter((source) => mentionedName(source, source.name, true)) : [];
	// Never silently substitute the only available source for an explicitly named, unread file.
	const filename = /[\p{L}\p{N}_.-]+\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|markdown|rtf|od[tsp]|json|log|pages|numbers|key)\b/giu;
	if (!direct.length && [...lower.matchAll(filename)].some(([name]) =>
		!mentioned.some((source) => source.name.toLowerCase().endsWith(name)))) return;
	const candidates = direct.length ? direct : mentioned.length ? mentioned : sources;
	if (candidates.some((source) => source.label && !specific.length &&
		candidates.some((other) => source !== other && source.name.toLowerCase() === other.name.toLowerCase()))) return;
	const cell = /^(.+)!\$?([a-z]{1,3})\$?([1-9]\d*)$/i.exec(label);
	const page = /^(?:pp?\.|page)|[頁页]/i.test(label);
	const number = Number(/\d+/.exec(label)?.[0]);
	const last = Number(/[-–]\s*L?(\d+)$/i.exec(label)?.[1]);
	if (last < number) return;
	const matches: Reference[] = [];
	if (label.startsWith(":") && !direct.length) return;
	for (const source of candidates) {
		if (cell) {
			const sheet = cell[1]?.replace(/^'|'$/g, "").toLowerCase();
			const address = `${cell[2]?.toUpperCase()}${cell[3]}`;
			for (const row of source.rows) {
				if (row.sheet?.toLowerCase() === sheet && sheetCells(row).some((part) => part.address === address)) {
					matches.push({ source, row, cell: address });
				}
			}
		} else if (page) {
			const row = source.rows.find((item) => item.page === number);
			if (row) matches.push({ source, row, page: number, through: last > number ? last : undefined });
		} else {
			for (const row of source.rows.filter((item) => item.line === number)) matches.push({ source, row, through: last > number ? last : undefined });
		}
	}
	const ref = matches.length === 1 ? matches[0] : undefined;
	if (ref && (ref.page !== undefined || ref.through !== undefined)) {
		// A link to a range promises the entire range. Count recorded locations so a large
		// generated line number cannot make us loop over arbitrary amounts of missing text.
		const positions = new Set<number>();
		for (const [index, row] of ref.source.rows.entries()) {
			if (!inReference(ref, row)) continue;
			if (conflictingLines(row, ref.source.rows[index - 1])) return;
			positions.add(ref.page === undefined ? row.line : row.page ?? 0);
		}
		if (ref.through !== undefined && positions.size !== ref.through - number + 1) return;
	}
	return ref;
}

export function wasDeclined(tool: ToolItem) {
	return tool.status === "error" && (tool.name === "write" || tool.name === "delete") &&
		/^(?:the )?user (?:chose not to|already declined)\b/i.test(tool.note?.trim() ?? "");
}

/** Count repeated reads once, and keep user decisions separate from failed steps. */
export function activitySummary(tools: ToolItem[], workspace: string, trash = "Trash") {
	const completed = tools.filter((tool) => tool.status === "done");
	const declined = tools.filter(wasDeclined).length;
	const issues = tools.filter((tool) => tool.status === "error" || tool.status === "interrupted").length - declined;
	const label = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
	const parts = new Map<string, string>();
	const reads = new Set<string>();
	const pages = new Set<string>();
	const saves = new Set<string>();
	let removed = 0;
	for (const tool of completed) {
		const path = toolPath(tool, workspace);
		switch (tool.name) {
			case "read":
				if (webAddress(path)) {
					pages.add(path);
					parts.set("web", `Read ${label(pages.size, "page")}`);
				} else if (path && readRows(tool).length) {
					reads.add(pathKey(path, workspace));
					parts.set("read", `Read ${label(reads.size, "file")}`);
				} else parts.set("other", "");
				break;
			case "write":
				if (path) {
					saves.add(pathKey(path, workspace));
					parts.set("write", `Saved ${label(saves.size, "file")}`);
				}
				break;
			case "delete":
				removed++;
				parts.set("delete", `Moved ${label(removed, "item")} to ${trash}`);
				break;
			case "grep": case "find": case "ls": parts.set("search", "Searched files"); break;
			case "calculate": parts.set("calculate", "Calculated"); break;
			case "search": parts.set("search-web", "Searched the web"); break;
			case "ask": parts.set("ask", "Asked you"); break;
			default: parts.set("other", "");
		}
	}
	const summary = parts.size && parts.size <= 3 && !parts.has("other") ? [...parts.values()].join(" · ") : label(tools.length, "step");
	return { summary, issues, declined, completed: completed.length };
}

export interface Difference {
	kind: "add" | "remove" | "same";
	left?: Passage;
	right?: Passage;
}

/** A bounded line diff. Never present a comparison of excerpts as a comparison of entire documents. */
export function comparePassages(left: Source, right: Source) {
	const cap = 500;
	const lines = (source: Source) => source.rows.filter((row) => row.text.trim() && !/^## (?:Page \d+|Sheet: )/.test(row.text));
	const a = lines(left);
	const b = lines(right);
	const n = Math.min(a.length, cap);
	const m = Math.min(b.length, cap);
	const stride = m + 1;
	const counts = new Uint16Array((n + 1) * stride);
	const at = (i: number, j: number) => counts[i * stride + j] ?? 0;
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			counts[i * stride + j] = a[i]?.text === b[j]?.text ? 1 + at(i + 1, j + 1) : Math.max(at(i, j + 1), at(i + 1, j));
		}
	}
	const changes: Difference[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && a[i]?.text === b[j]?.text) changes.push({ kind: "same", left: a[i++], right: b[j++] });
		else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1))) changes.push({ kind: "remove", left: a[i++] });
		else changes.push({ kind: "add", right: b[j++] });
	}
	return { changes, capped: a.length > n || b.length > m };
}

/** Preserve the actual destination in receipts, including when the model dropped a subfolder. */
export function destinationLabel(path: string, workspace: string): string {
	const windows = workspace.includes("\\");
	const prefix = `${workspace.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
	const normalized = path.replaceAll("\\", "/");
	const inside = windows ? normalized.toLowerCase().startsWith(prefix.toLowerCase()) : normalized.startsWith(prefix);
	if (!workspace || !inside) return path;
	const relative = normalized.slice(prefix.length);
	return windows ? relative.replaceAll("/", "\\") : relative;
}

/** Reconcile folder deletions and repeated writes before offering file actions or counting outputs. */
function fileChanges(tools: ToolItem[], workspace: string, replaced?: Map<ToolItem, ToolItem>) {
	const latest = new Map<string, ToolItem>();
	for (const step of tools) {
		if (step.name !== "write" && step.name !== "delete") continue;
		const key = pathKey(toolPath(step, workspace), workspace);
		if (key && step.name === "delete" && (step.status === "done" || step.status === "interrupted")) {
			for (const [old, item] of latest) {
				if (item.status === "done" && old.startsWith(`${key}/`)) {
					if (item.name === "write") replaced?.set(item, step);
					latest.delete(old);
				}
			}
		}
		const prior = latest.get(key);
		if (prior?.name === "write" && prior.status === "done") replaced?.set(prior, step);
		latest.set(key, step);
	}
	return latest;
}

/** A saved path may now refer to another version. A user declining a change leaves the previous receipt intact. */
export function laterFileChanges(tools: ToolItem[], workspace: string) {
	const replaced = new Map<ToolItem, ToolItem>();
	fileChanges(tools.filter((tool) => tool.status === "done" || tool.status === "interrupted"), workspace, replaced);
	return replaced;
}

function confirmedFiles(latest: Map<string, ToolItem>, workspace: string) {
	return [...latest.values()].flatMap((item) => {
		const path = toolPath(item, workspace);
		return path && item.name === "write" && item.status === "done" ? [{ path, item }] : [];
	});
}

export function savedFiles(tools: ToolItem[], workspace: string) {
	// A declined change leaves the earlier file intact. Still report the decline in reviewFiles.
	return confirmedFiles(fileChanges(tools.filter((step) => !wasDeclined(step)), workspace), workspace);
}

/** File status comes from completed tools, independently of any claim in the generated reply. */
export function reviewFiles(tools: ToolItem[], workspace: string) {
	const latest = fileChanges(tools, workspace);
	const problems: string[] = [];
	let declined = 0;
	for (const item of latest.values()) {
		if (item.status === "done" || item.status === "running") continue;
		const path = toolPath(item, workspace);
		const label = item.name === "write" ? "Save" : "Deletion";
		if (wasDeclined(item)) declined++;
		const state = wasDeclined(item) ? "declined" : item.status === "interrupted" ? "interrupted" : "could not be confirmed";
		problems.push(`${label} ${state} for ${fileName(path) || "this file"}.`);
	}
	return { problems, declined };
}
