import { useId, useLayoutEffect, useRef, useState } from "react";
import { excerptLabel, fieldReference, fileName, locate, type Reference, references, sameFile, type Source, toolPath } from "./evidence.ts";
import { AlertIcon, CalculatorIcon, CompareIcon, DisclosureIcon, DocumentIcon, GlobeIcon } from "./icons.tsx";
import { Comparison } from "./source-view.tsx";
import type { ToolItem } from "./state.ts";
import { cn, ghostButton } from "./ui.ts";

/** Only text nodes of sanitized Markdown become controls. The callback closes over a matched source,
 * never a filename or an index supplied by HTML. The original remains readable without JavaScript. */
export function linkReferences(root: HTMLElement, sources: Source[], show: (reference: Reference) => void) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	// Markdown may put a filename and its citation in different inline elements.
	// Preserve the preceding context across those boundaries, including a table's column heading.
	const nodes: { node: Text; prefix: string }[] = [];
	let block: Element | null | undefined;
	let prefix = "";
	while (walker.nextNode()) {
		const node = walker.currentNode;
		if (!(node instanceof Text)) continue;
		const container = node.parentElement?.closest("p, li, td, th, h1, h2, h3, h4, h5, h6");
		if (block !== container) {
			block = container;
			const column = block instanceof HTMLTableCellElement ? block.closest("table")?.tHead?.rows[0]?.cells[block.cellIndex] : undefined;
			prefix = column && column !== block ? `${column.textContent} ` : "";
		}
		if (!node.parentElement?.closest("a, button, pre")) nodes.push({ node, prefix });
		prefix = (prefix + node.data).slice(-160);
	}
	const cleanups: Array<() => void> = [];
	for (const { node, prefix } of nodes) {
		const text = node.data;
		const parts: Node[] = [];
		let position = 0;
		for (const match of text.matchAll(references)) {
			const label = match[0];
			const context = (prefix + text.slice(Math.max(0, match.index - 160), match.index)).slice(-160);
			const target = locate(sources, label, context);
			if (!target) continue;
			const control = document.createElement("button");
			control.type = "button";
			const sourceName = target.source.name;
			const start = /^(:|#L)/i.test(label) && text.slice(0, match.index).toLowerCase().endsWith(sourceName.toLowerCase()) ?
				Math.max(position, match.index - sourceName.length) : match.index;
			control.textContent = text.slice(start, match.index + label.length);
			control.className = "inline max-w-full rounded-sm text-left text-accent underline decoration-accent/50 underline-offset-[3px] [overflow-wrap:anywhere] hover:bg-accent/10 hover:decoration-accent";
			control.setAttribute("aria-haspopup", "dialog");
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

type Show = (ref: Reference) => void;

function SourceButton({ source, show }: { source: Source; show: Show }) {
	const row = source.rows[0];
	if (!row) return null;
	const label = source.label ?? source.name;
	const ocr = source.rows.some((part) => part.ocr);
	const location = excerptLabel(source);
	return (
		<button type="button" title={source.path} data-testid="source-passage" aria-haspopup="dialog" aria-label={`View excerpts from ${label}, ${location}${ocr ? ", OCR" : ""}${source.partial ? ", excerpts only" : ""}${source.warnings.length ? ", check extraction" : ""}`}
			className="group col-span-1 flex min-h-14 min-w-0 items-center gap-3 rounded-xl border border-line/75 bg-surface/55 px-3 py-2.5 text-left only:col-span-full hover:border-accent/50 hover:bg-surface"
			onClick={() => show({ source, row, overview: true })}>
			<span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sunken [&_svg]:size-[19px]">
				{source.url ? <GlobeIcon /> : <DocumentIcon name={source.name} small />}
			</span>
			<span className="min-w-0 flex-1">
				<span className="line-clamp-2 font-medium leading-snug text-fg [overflow-wrap:anywhere]">{label}</span>
				<span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.82rem]">
					<span className="truncate">{location}</span>
					{source.partial && <span data-testid="source-partial">· Excerpts only</span>}
					{ocr && <span className="shrink-0 rounded bg-accent/10 px-1 text-[0.69rem] font-semibold tracking-wide text-accent" title="Includes text recognized from a scan">OCR</span>}
					{source.warnings.length > 0 && (
						<span data-testid="extraction-warning" className="inline-flex items-center gap-1 text-warning" title={source.warnings.join("\n")}>
							<AlertIcon /> Check extraction
						</span>
					)}
				</span>
			</span>
			<span className="inline-flex group-hover:text-accent"><DisclosureIcon /></span>
		</button>
	);
}

function SourceValues({ source, limit, show }: { source: Source; limit: number; show: Show }) {
	const name = source.label ?? source.name;
	return (
		<div data-testid="value-group">
			<h4 className="sticky top-0 flex items-center gap-1.5 border-b border-line bg-sunken px-3 py-1.5 text-[0.84rem] font-medium text-fg" title={source.path}>
				{source.url ? <GlobeIcon /> : <DocumentIcon name={source.name} small />}
				<span className="truncate">{name}</span>
			</h4>
			<dl className="divide-y divide-line">
				{source.fields.slice(0, limit).map((field) => {
					const ref = fieldReference(source, field);
					const position = field.sheet ? `${field.sheet}!${field.key}` : field.page ? `p. ${field.page}` : `L${field.line}`;
					const label = `${name} · ${position}`;
					return (
						<div key={JSON.stringify(field)} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] items-baseline gap-x-4 px-3 py-1.5 [overflow-wrap:anywhere]">
							<dt className="flex min-w-0 flex-wrap items-baseline gap-x-2">
								{!field.sheet && <span className="font-medium text-fg">{field.key}</span>}
								{ref ? (
									<button type="button" className={cn("rounded-sm text-left text-accent hover:underline", !field.sheet && "text-xs")} title={label} aria-haspopup="dialog"
										aria-label={`View ${label}`} data-testid="value-source" onClick={() => show(ref)}>{position}</button>
								) : <span className="text-xs" title={label}>{position}</span>}
							</dt>
							<dd className="text-right text-fg tabular-nums">{field.value}</dd>
						</div>
					);
				})}
			</dl>
		</div>
	);
}

function Values({ sources, calculations, show }: { sources: Source[]; calculations: ToolItem[]; show: Show }) {
	const [open, setOpen] = useState(false);
	const [limit, setLimit] = useState(40);
	const panel = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (open) panel.current?.scrollIntoView({ block: "nearest" });
	}, [open]);
	const count = sources.reduce((sum, source) => sum + source.fields.length, 0);
	if (!count && !calculations.length) return null;
	const groups = [];
	let remaining = open ? limit : 0;
	for (const source of sources) {
		if (remaining <= 0) break;
		if (!source.fields.length) continue;
		groups.push(<SourceValues source={source} limit={remaining} show={show} key={source.path} />);
		remaining -= source.fields.length;
	}
	const parts = [
		count > 0 && `${count} extracted ${count === 1 ? "value" : "values"}`,
		calculations.length > 0 && `${calculations.length} ${calculations.length === 1 ? "calculation" : "calculations"}`,
	].filter(Boolean);
	return (
		<div data-testid="work-record" ref={panel} className="scroll-mb-8">
			<button type="button" aria-expanded={open} className={cn(ghostButton, "-ml-2 inline-flex min-h-8 items-center gap-2 text-left text-[0.85rem]")}
				onClick={() => setOpen(!open)}>
				{calculations.length > 0 && <CalculatorIcon />}
				{parts.join(" · ")} <DisclosureIcon open={open} />
			</button>
			{open && (
				<div className="mt-1 max-h-[min(21rem,42vh)] divide-y divide-line overflow-auto rounded-xl border border-line bg-surface">
					{calculations.map((step) => (
						<div className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2 font-mono text-[0.86rem]" key={step.id} data-testid="calculation">
							<span className="min-w-0 text-fg [overflow-wrap:anywhere]">{String(step.args.expression ?? "Calculation")}</span>
							<span className="min-w-0 font-semibold text-accent tabular-nums [overflow-wrap:anywhere]">= {step.calculation}</span>
						</div>
					))}
					{groups}
					{count > limit && <button type="button" className={cn(ghostButton, "w-full !rounded-none py-2")} onClick={() => setLimit(limit + 40)}>Show more values</button>}
				</div>
			)}
		</div>
	);
}

const previewCount = 4;

function SourceCards({ sources, show }: { sources: Source[]; show: Show }) {
	const [all, setAll] = useState(false);
	const grid = useRef<HTMLDivElement>(null);
	const id = useId();
	const more = sources.length - previewCount;
	useLayoutEffect(() => {
		// The new cards appear before the disclosure. Put keyboard users at the first one.
		if (!all) return;
		const first = grid.current?.children.item(previewCount);
		if (first instanceof HTMLButtonElement) first.focus();
	}, [all]);
	return (
		<>
			<div id={id} ref={grid} className="grid min-w-0 grid-cols-1 gap-2 @min-[480px]/evidence:grid-cols-2">
				{(all ? sources : sources.slice(0, previewCount)).map((source) => <SourceButton source={source} key={source.path} show={show} />)}
			</div>
			{more > 0 && (
				<button type="button" aria-expanded={all} aria-controls={id} data-testid="toggle-sources"
					className={cn(ghostButton, "-ml-2 inline-flex items-center gap-1.5 self-start text-[0.85rem]")} onClick={() => setAll(!all)}>
					{all ? "Show fewer sources" : `Show ${more} more ${more === 1 ? "source" : "sources"}`}
					<span className={cn("inline-flex", all && "rotate-180")}><DisclosureIcon open /></span>
				</button>
			)}
		</>
	);
}

export function TurnEvidence(props: {
	sources: Source[];
	tools: ToolItem[];
	attachments: string[];
	workspace: string;
	working: boolean;
	show: Show;
}) {
	const { tools, attachments, workspace, working, show } = props;
	const [compare, setCompare] = useState(false);
	const sources = props.sources.filter((source) => source.rows.length);
	const read = tools.filter((step) => step.name === "read");
	const unread = attachments.filter((file) => !read.some((step) => step.status === "done" && sameFile(toolPath(step, workspace), file, workspace)));
	if (working) {
		return attachments.length > 0 ? (
			<p role="status" className="text-sm text-muted" data-testid="task-progress">
				{attachments.length - unread.length} of {attachments.length} {attachments.length === 1 ? "attachment" : "attachments"} opened
			</p>
		) : null;
	}
	const calculations = tools.filter((step) => step.calculation !== undefined);
	const notes = props.sources.filter((source) => !source.rows.length && source.warnings.length)
		.map((source) => `${source.label ?? source.name} · ${source.warnings[0]}`);
	if (unread.length) notes.unshift(`No successful read recorded for ${unread.map(fileName).join(", ")}.`);
	if (!sources.length && !calculations.length && !notes.length) return null;
	return (
		<section aria-label="Sources and calculations" className="@container/evidence mt-1.5 flex min-w-0 flex-col gap-2 text-sm text-muted" data-testid="evidence">
			{sources.length > 0 && (
				<>
					<div className="flex min-h-6 items-center gap-2">
						<h3 className="inline-flex items-center gap-2 text-[0.9rem] font-semibold text-fg">
							{sources.length === 1 ? "Source" : <>Sources <span className="rounded-md bg-hover px-1.5 text-xs font-medium text-muted tabular-nums">{sources.length}</span></>}
						</h3>
						{sources.length >= 2 && (
							<button type="button" className={cn(ghostButton, "ml-auto inline-flex min-h-7 items-center gap-1.5 text-[0.85rem] font-medium")} aria-haspopup="dialog" data-testid="compare-sources" onClick={() => setCompare(true)}>
								<CompareIcon /> Compare text
							</button>
						)}
					</div>
					<SourceCards sources={sources} show={show} />
				</>
			)}
			{notes.map((note) => (
				<div key={note} className="flex items-start gap-2 text-[0.85rem] text-warning" data-testid="extraction-warning">
					<span className="mt-0.5"><AlertIcon /></span>
					<p className="min-w-0 [overflow-wrap:anywhere]">{note}</p>
				</div>
			))}
			<Values sources={sources} calculations={calculations} show={show} />
			{compare && <Comparison sources={sources} close={() => setCompare(false)} />}
		</section>
	);
}
