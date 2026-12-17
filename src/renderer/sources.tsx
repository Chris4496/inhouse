import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform } from "../shared/types.ts";
import { comparePassages, destinationLabel, fileName, locate, type Reference, references, savedFiles, type Source, toolPath } from "./evidence.ts";
import { Modal } from "./modal.tsx";
import { platformCopy } from "./platform.ts";
import type { ToolItem } from "./state.ts";
import { button, chip, cn, ghostButton, linkButton } from "./ui.ts";

/** Only text nodes of sanitized Markdown become controls. The callback closes over a matched source,
 * never a filename or an index supplied by HTML. The original remains readable without JavaScript. */
export function linkReferences(root: HTMLElement, sources: Source[], show: (reference: Reference) => void) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const nodes: Text[] = [];
	while (walker.nextNode()) {
		const node = walker.currentNode;
		if (node instanceof Text && !node.parentElement?.closest("a, button, pre")) nodes.push(node);
	}
	const cleanups: Array<() => void> = [];
	for (const node of nodes) {
		const text = node.data;
		const parts: Node[] = [];
		let position = 0;
		for (const match of text.matchAll(references)) {
			const label = match[0];
			const context = text.slice(Math.max(0, match.index - 120), match.index);
			const block = node.parentElement?.closest("p,li,td,th");
			let reference = locate(sources, label, context);
			if (!reference && block) {
				const column = block instanceof HTMLTableCellElement ? block.closest("table")?.tHead?.rows[0]?.cells[block.cellIndex] : undefined;
				reference = locate(sources, label, column?.textContent ?? block.textContent ?? "");
			}
			if (!reference) continue;
			const target = reference;
			const control = document.createElement("button");
			control.type = "button";
			const sourceName = target.source.name;
			const start = /^(:|#L)/i.test(label) && context.toLowerCase().endsWith(sourceName.toLowerCase()) ?
				Math.max(position, match.index - sourceName.length) : match.index;
			control.textContent = text.slice(start, match.index + label.length);
			control.className = "text-accent underline underline-offset-2 hover:no-underline";
			control.title = `Show passage in ${target.source.label ?? target.source.name}`;
			control.dataset.testid = "reference";
			control.onclick = () => show(target);
			parts.push(document.createTextNode(text.slice(position, start)), control);
			position = match.index + label.length;
		}
		if (!parts.length) continue;
		parts.push(document.createTextNode(text.slice(position)));
		const span = document.createElement("span");
		span.append(...parts);
		node.replaceWith(span);
		cleanups.push(() => span.replaceWith(node));
	}
	return () => { for (const cleanup of cleanups) cleanup(); };
}

function FileActions({ path, platform, original = false }: { path: string; platform: AppPlatform; original?: boolean }) {
	const [error, setError] = useState(false);
	const open = (reveal: boolean) => {
		setError(false);
		void window.desk.openFile(path, reveal).catch(() => setError(true));
	};
	return (
		<div className="flex flex-wrap items-center gap-1 text-[0.85rem]">
			<button type="button" className={linkButton} onClick={() => open(false)}>{original ? "Open original" : "Open"}</button>
			<button type="button" className={ghostButton} title={`Show in ${platformCopy(platform).fileManager}`} onClick={() => open(true)}>Show in Folder</button>
			{error && <span role="alert" className="w-full text-danger">This file is missing or no longer available here.</span>}
		</div>
	);
}

export function GeneratedFiles(props: { tools: ToolItem[]; workspace: string; platform: AppPlatform }) {
	const files = savedFiles(props.tools, props.workspace);
	if (!files.length) return null;
	return (
		<section className="divide-y divide-line rounded-xl border border-line bg-surface px-3" data-testid="generated-files" aria-label="Saved files">
			{files.map(({ path, item }) => (
				<div className="flex flex-wrap items-center justify-between gap-2 py-2.5" key={path}>
					<div className="min-w-0 flex-1 basis-36">
						<p className="font-medium [overflow-wrap:anywhere]" title={path}>{destinationLabel(path, props.workspace)}</p>
						<p className="text-xs text-muted" title={item.verification}>
							{item.verified ? "Saved and checked" : "Saved"}{item.verified && /\.xlsx$/i.test(path) && " · Formulas calculate on opening"}
						</p>
					</div>
					<FileActions path={path} platform={props.platform} />
				</div>
			))}
		</section>
	);
}

/** A recorded source, with the line, page or cell the user selected brought into view. */
export function SourceModal({ reference, platform, close }: { reference: Reference; platform: AppPlatform; close(): void }) {
	const { source, row, cell } = reference;
	const index = source.rows.indexOf(row);
	const [start, setStart] = useState(Math.max(0, index - 40));
	const end = Math.min(start + 150, source.rows.length);
	const target = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => { target.current?.scrollIntoView({ block: "center" }); }, []);
	const description = row.page ? `Page ${row.page}${row.ocr ? " · OCR" : ""}` : row.sheet ? `${row.sheet}${cell ? `!${cell}` : ""}` : `Line ${row.line}`;
	return (
		<Modal titleId="source-title" testId="source-view" className="max-w-[800px]" onDismiss={close}>
			<div className="flex items-start justify-between gap-4">
				<div className="min-w-0">
					<h2 id="source-title" className="truncate font-semibold" title={source.path}>{source.label ?? source.name} · {description}</h2>
					<p className="text-sm text-muted">Text read during this reply. The original may have changed.</p>
				</div>
				<button type="button" className={button} onClick={close}>Close</button>
			</div>
			{source.warnings.map((warning) => <p key={warning} className="mt-2 text-sm text-muted">{warning}</p>)}
			<div className="my-4 max-h-[48vh] overflow-auto rounded-lg bg-sunken py-2 font-mono text-sm">
				{start > 0 && <button type="button" className={ghostButton} onClick={() => setStart(Math.max(0, start - 140))}>Earlier lines</button>}
				{source.rows.slice(start, end).map((part) => (
					<div key={JSON.stringify(part)} ref={part === row ? target : undefined}
						className={cn("flex gap-3 px-3 py-0.5", part === row && "bg-accent/15 font-semibold")} data-highlighted={part === row}>
						<span className="w-12 shrink-0 text-right text-muted">{part.line}</span>
						<span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{part.text}</span>
					</div>
				))}
				{end < source.rows.length && <button type="button" className={ghostButton} onClick={() => setStart(end - 10)}>Later lines</button>}
			</div>
			<FileActions path={source.path} platform={platform} original />
		</Modal>
	);
}

function Comparison({ sources, close }: { sources: Source[]; close(): void }) {
	const [first, setFirst] = useState(0);
	const [second, setSecond] = useState(1);
	const left = sources[first];
	const right = sources[second];
	const diff = useMemo(() => left && right && left !== right ? comparePassages(left, right) : undefined, [left, right]);
	const select = (label: string, value: number, choose: (n: number) => void) => (
		<label className="min-w-0 flex-1 text-sm text-muted">{label}
			<select className="mt-1 w-full rounded-md border border-line bg-bg p-2 text-fg" value={value} onChange={(event) => choose(Number(event.target.value))}>
				{sources.map((source, index) => <option key={source.path} value={index}>{source.label ?? source.name}</option>)}
			</select>
		</label>
	);
	return (
		<Modal titleId="compare-title" testId="comparison" className="max-w-[860px]" onDismiss={close}>
			<div className="flex items-center justify-between">
				<h2 id="compare-title" className="text-lg font-semibold">Compare extracted text</h2>
				<button type="button" className={button} onClick={close}>Close</button>
			</div>
			<div className="my-3 flex gap-3">{select("Original", first, setFirst)}{select("Revised", second, setSecond)}</div>
			<p className="mb-3 text-sm text-muted">
				Only passages read in this reply are compared. Blank lines and page headings are skipped.
				{diff?.capped && " Showing the first 500 lines of each excerpt."}
			</p>
			{!diff ? <p>Select two different files.</p> : (
				<>
					<p className="mb-2 text-sm">{diff.changes.filter((r) => r.kind === "remove").length} removed · {diff.changes.filter((r) => r.kind === "add").length} added</p>
					<div className="max-h-[50vh] overflow-auto rounded-lg border border-line text-sm">
						{diff.changes.map(({ left, right, kind }) => (
							<div key={JSON.stringify([left, right])} data-change={kind}
								className={cn("flex gap-3 px-3 py-1.5", kind === "add" && "bg-accent/15", kind === "remove" && "bg-danger/10")}>
								<span className="w-20 shrink-0 font-mono text-xs text-muted">{left?.line ?? "–"} / {right?.line ?? "–"}</span>
								<span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
									{kind === "add" ? <ins className="text-accent no-underline">+ {right?.text}</ins> :
										kind === "remove" ? <del className="text-danger">− {left?.text}</del> : left?.text}
								</span>
							</div>
						))}
					</div>
				</>
			)}
		</Modal>
	);
}

export function TurnEvidence(props: {
	sources: Source[];
	tools: ToolItem[];
	attachments: string[];
	workspace: string;
	working: boolean;
	show(ref: Reference): void;
}) {
	const { tools, attachments, workspace, working } = props;
	const [compare, setCompare] = useState(false);
	const sources = props.sources.filter((source) => source.rows.length);
	const read = tools.filter((step) => step.name === "read");
	const failed = tools.filter((step) => (working || (step.name !== "write" && step.name !== "delete")) &&
		(step.status === "error" || step.status === "interrupted"));
	const calculations = tools.filter((step) => step.calculation !== undefined);
	const fields = sources.flatMap((source) => source.fields.map((field) => ({ source, field })));
	const unread = attachments.filter((file) => !read.some((step) => step.status === "done" && toolPath(step, workspace) === file));
	const notes = [...new Set(read.filter((step) => step.warning).map((step) => `${fileName(toolPath(step, workspace))} · ${step.warning}`))];
	const finished = tools.filter((step) => step.status === "done").length;
	if (working) return tools.length > 1 || attachments.length > 0 ? (
		<p role="status" className="text-sm text-muted" data-testid="task-progress">
			{finished} steps completed{failed.length > 0 && ` · ${failed.length} unsuccessful`}
			{attachments.length > 0 && ` · ${attachments.length - unread.length} of ${attachments.length} attachments opened`}
		</p>
	) : null;
	if (!sources.length && !failed.length && !unread.length && !calculations.length && !notes.length) return null;
	return (
		<div className="flex min-w-0 flex-col gap-1.5 text-[0.85rem] text-muted" data-testid="evidence">
			{failed.length > 0 && <p>{failed.length} {failed.length === 1 ? "step was" : "steps were"} unsuccessful or interrupted. Check the steps above.</p>}
			{unread.length > 0 && <p className="[overflow-wrap:anywhere]">No successful read recorded for {unread.map(fileName).join(", ")}.</p>}
			{notes.map((note) => <p key={note} className="[overflow-wrap:anywhere]" data-testid="extraction-warning">{note}</p>)}
			{sources.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5">
					<span>Sources</span>
					{sources.map((source) => {
						const row = source.rows[0];
						if (!row) return null;
						return (
							<button type="button" key={source.path} className={cn(chip, "hover:text-fg")} title={source.path}
								data-testid="source-passage" onClick={() => props.show({ source, row })}>
								<span className="truncate">{source.label ?? source.name}</span>
								{source.rows.some((item) => item.ocr) && <span className="shrink-0 text-xs">OCR</span>}
							</button>
						);
					})}
					{sources.length >= 2 && <button type="button" className={ghostButton} data-testid="compare-sources" onClick={() => setCompare(true)}>Compare text</button>}
				</div>
			)}
			{(fields.length > 0 || calculations.length > 0) && (
				<details data-testid="work-record">
					<summary className="cursor-pointer hover:text-fg">Extracted values and calculations</summary>
					<div className="mt-2 max-h-48 overflow-auto rounded-lg bg-sunken p-2">
						{fields.map(({ source, field }) => (
							<div key={`${source.path}/${field.sheet}/${field.page}/${field.line}/${field.key}/${field.value}`} className="flex flex-wrap gap-x-3 px-1 py-0.5">
								<span>{source.label ?? source.name} · {field.sheet ? `${field.sheet}!` : field.page ? `p. ${field.page} · ` : `L${field.line} · `}{field.key}</span>
								<span className="text-fg [overflow-wrap:anywhere]">{field.value}</span>
							</div>
						))}
						{calculations.map((step) => <p className="px-1 text-fg [overflow-wrap:anywhere]" key={step.id}>{String(step.args.expression)} = {step.calculation}</p>)}
					</div>
				</details>
			)}
			{compare && <Comparison sources={sources} close={() => setCompare(false)} />}
		</div>
	);
}
