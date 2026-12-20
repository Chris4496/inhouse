import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Passage } from "../../agent/extensions/documents/records.ts";
import type { AppPlatform } from "../shared/types.ts";
import { CopyButton } from "./components.tsx";
import { comparePassages, excerptLabel, inReference, type Reference, referenceText, sheetCells, type Source } from "./evidence.ts";
import { FileActions } from "./file-results.tsx";
import { AlertIcon, CloseIcon, CompareIcon, DocumentIcon, GlobeIcon, OpenIcon, SwapIcon } from "./icons.tsx";
import { Modal } from "./modal.tsx";
import { button, cn, ghostButton, iconButton } from "./ui.ts";

function Close({ onClick }: { onClick(): void }) {
	return (
		<button type="button" className={cn(iconButton, "shrink-0")} title="Close" aria-label="Close" onClick={onClick}>
			<CloseIcon />
		</button>
	);
}

function location({ source, overview, row, page, cell, through }: Reference) {
	if (overview) return excerptLabel(source);
	if (row.sheet) return cell ? `${row.sheet}!${cell}` : row.sheet;
	if (page !== undefined) return through ? `Pages ${page}–${through}` : `Page ${page}`;
	const lines = through ? `Lines ${row.line}–${through}` : `Line ${row.line}`;
	return row.page ? `Page ${row.page} · ${lines}` : lines;
}

/** Align sparse columns across the visible rows of each sheet. Larger sheets wrap into labelled cells. */
function sheetLayout(rows: Passage[]) {
	const columns = new Map<string, string[]>();
	const cells = new Map<Passage, ReturnType<typeof sheetCells>>();
	for (const row of rows) {
		if (!row.sheet || row.text.startsWith("## Sheet: ")) continue;
		const parts = sheetCells(row);
		if (!parts[0]?.address) continue;
		cells.set(row, parts);
		const layout = columns.get(row.sheet) ?? [];
		for (const { column } of parts) {
			if (layout.length > 4) break;
			if (column && !layout.includes(column)) layout.push(column);
		}
		columns.set(row.sheet, layout);
	}
	for (const layout of columns.values()) {
		// Excel columns run from Z to AA, not A to AA.
		layout.sort((a, b) => a.length - b.length || a.localeCompare(b));
	}
	return { columns, cells };
}

function PassageText({ row, cell, layout }: { row: Passage; cell?: string; layout: ReturnType<typeof sheetLayout> }) {
	if (row.page && /^## Page \d+( \(OCR\))?$/.test(row.text)) {
		return <span className="font-semibold">Page {row.page}{row.ocr && " · OCR"}</span>;
	}
	if (row.sheet && row.text.startsWith("## Sheet: ")) return <span className="font-semibold">{row.sheet}</span>;
	const parts = layout.cells.get(row);
	if (!row.sheet || !parts) return row.text;
	const columns = layout.columns.get(row.sheet) ?? [];
	const aligned = columns.length > 0 && columns.length <= 4;
	return (
		<span className="grid gap-1.5 tabular-nums"
			style={{ gridTemplateColumns: aligned ? `repeat(${columns.length}, minmax(0, 1fr))` : "repeat(auto-fit, minmax(min(100%, 9rem), 1fr))" }}>
			{parts.map(({ address, column, value }) => {
				const style = aligned && column ? { gridColumn: columns.indexOf(column) + 1 } : undefined;
				return address === cell && cell
					? <mark key={cell} style={style} className="rounded-md border border-accent bg-accent px-2 py-1 font-semibold text-bg" data-testid="cited-cell">{cell}: {value}</mark>
					: <span key={address ?? value} style={style} className="rounded-md border border-line/75 bg-surface px-2 py-1">
						{address && <span className="mr-1.5 font-mono text-xs text-muted">{address}</span>}{value}
					</span>;
			})}
		</span>
	);
}

/** Display the recorded snapshot, not a new read of a possibly changed file. */
export function SourceModal({ reference, platform, close }: { reference: Reference; platform: AppPlatform; close(): void }) {
	const { source, row, cell } = reference;
	const index = source.rows.indexOf(row);
	const [start, setStart] = useState(Math.max(0, index - 40));
	const end = Math.min(start + 150, source.rows.length);
	const visible = useMemo(() => source.rows.slice(start, end), [source.rows, start, end]);
	const layout = useMemo(() => sheetLayout(visible), [visible]);
	const target = useRef<HTMLDivElement>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const selected = start <= index && index < end;
	useLayoutEffect(() => {
		const pane = viewport.current;
		if (pane && target.current && start <= index && index < end) {
			// Keep the header and footer in place even for an excerpt taller than the window.
			const anchor = target.current.querySelector("mark") ?? target.current;
			pane.scrollTop = Math.max(0, anchor.offsetTop - Math.min(pane.clientHeight / 3, 96));
		} else if (pane) pane.scrollTop = 0;
	}, [index, start, end]);
	return (
		<Modal titleId="source-title" testId="source-view" className="max-w-[760px] !p-0" onDismiss={close}>
			<div className="flex max-h-[86vh] flex-col">
				<header className="flex shrink-0 items-start gap-3 border-b border-line px-5 py-4">
					{source.url ? <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent/10 text-accent"><GlobeIcon /></span>
						: <DocumentIcon name={source.name} />}
					<div className="min-w-0 flex-1">
						<h2 id="source-title" className="truncate text-[1.08rem] font-semibold" title={source.path}>{source.label ?? source.name}</h2>
						<p className="truncate text-sm text-muted">{location(reference)}{source.partial && " · Excerpts only"}{(reference.overview ? source.rows.some((part) => part.ocr) : row.ocr) && " · Scanned text (OCR)"}</p>
					</div>
					<div className="flex items-center gap-1">
						<CopyButton text={() => referenceText(reference)} label={cell ? "Copy cell value" : reference.overview ? "Copy excerpt" : "Copy highlighted text"} testId="copy-excerpt" />
						<Close onClick={close} />
					</div>
				</header>
				{source.warnings.length > 0 && (
					<div className="flex max-h-[16vh] shrink-0 items-start gap-2 overflow-auto bg-warning/5 px-5 py-2 text-sm text-warning">
						<AlertIcon />
						<div className="min-w-0 [overflow-wrap:anywhere]">{source.warnings.map((text) => <p key={text}>{text}</p>)}</div>
					</div>
				)}
				<div className="relative min-h-0 flex-1 overflow-y-auto bg-bg py-3 text-[0.95rem] leading-relaxed" ref={viewport} data-testid="source-lines">
					{visible.map((part, offset) => {
						const active = inReference(reference, part);
						const previous = source.rows[start + offset - 1];
						return (
							<div key={JSON.stringify(part)}>
								{offset > 0 && previous && part.line > previous.line + 1 && (
									<p className="py-1 pl-5 font-mono text-sm text-muted" title="Some lines were not read">⋯</p>
								)}
								<div data-highlighted={active} ref={part === row ? target : undefined}
									className={cn("flex gap-4 border-l-[3px] py-1 pr-5 pl-2.5", active ? "border-accent bg-accent/10" : "border-transparent")}>
									<span className={cn("w-10 shrink-0 text-right font-mono text-xs leading-5 tabular-nums select-none", layout.cells.has(part) ? "pt-2" : "pt-0.5", active ? "text-accent" : "text-muted")}>{part.sheet && "L"}{part.line}</span>
									<span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"><PassageText row={part} layout={layout} cell={part === row ? cell : undefined} /></span>
								</div>
							</div>
						);
					})}
				</div>
				{(start > 0 || end < source.rows.length) && (
					<div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-sm">
						<button type="button" className={ghostButton} disabled={!start} onClick={() => setStart(Math.max(0, start - 140))}>Earlier lines</button>
						{!selected && <button type="button" className={ghostButton} onClick={() => setStart(Math.max(0, index - 40))}>{reference.overview ? "Back to start" : "Back to citation"}</button>}
						<button type="button" className={ghostButton} disabled={end === source.rows.length} onClick={() => setStart(end - 10)}>Later lines</button>
					</div>
				)}
				<footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
					<p className="min-w-40 flex-1 text-[0.84rem] text-muted">Excerpt from this reply. The original may have changed.</p>
					{source.url ? (
						<a href={source.url} target="_blank" rel="noopener noreferrer" title={source.url}
							className={cn(button, "inline-flex min-h-8 items-center gap-1.5 text-sm font-medium")} data-testid="open-page">
							Open in browser <OpenIcon />
						</a>
					) : <FileActions path={source.path} name={source.label ?? source.name} platform={platform} original />}
				</footer>
			</div>
		</Modal>
	);
}

export function Comparison({ sources, close }: { sources: Source[]; close(): void }) {
	const [first, setFirst] = useState(0);
	const [second, setSecond] = useState(1);
	const [changesOnly, setChangesOnly] = useState(false);
	const left = sources[first];
	const right = sources[second];
	const diff = useMemo(() => left && right && left !== right ? comparePassages(left, right) : undefined, [left, right]);
	if (!diff || !left || !right) return null;
	const removed = diff.changes.filter((r) => r.kind === "remove").length;
	const added = diff.changes.filter((r) => r.kind === "add").length;
	const rows = changesOnly ? diff.changes.filter((r) => r.kind !== "same") : diff.changes;
	const swap = () => { setFirst(second); setSecond(first); };
	const select = (label: string, value: number, other: number, choose: (n: number) => void) => (
		<label className="min-w-0 flex-1 text-sm font-medium text-muted">{label}
			<select className="mt-1 h-10 w-full cursor-pointer truncate rounded-lg border border-line bg-bg px-2.5 text-fg" value={value}
				onChange={(event) => {
					const index = Number(event.target.value);
					if (index === other) swap();
					else choose(index);
				}}>
				{sources.map((source, index) => <option key={source.path} value={index}>{source.label ?? source.name}</option>)}
			</select>
		</label>
	);
	return (
		<Modal titleId="compare-title" testId="comparison" className="max-w-[830px] !p-0" onDismiss={close}>
			<div className="flex max-h-[86vh] flex-col">
				<header className="flex items-center gap-2.5 px-5 pt-4">
					<CompareIcon /><h2 id="compare-title" className="flex-1 text-lg font-semibold">Compare excerpts</h2><Close onClick={close} />
				</header>
				<div className="mt-3 flex items-end gap-2 px-5">
					{select("Original", first, second, setFirst)}
					<button type="button" className={cn(iconButton, "mb-1")} aria-label="Swap files" title="Swap files" data-testid="swap-files" onClick={swap}><SwapIcon /></button>
					{select("Revised", second, first, setSecond)}
				</div>
				<div className="flex flex-wrap items-center gap-2 px-5 py-3 text-[0.88rem]">
					{removed || added ? (
						<>
							<span className="rounded-md bg-danger/10 px-2 py-0.5 font-medium text-danger">{removed} removed</span>
							<span className="rounded-md bg-accent/10 px-2 py-0.5 font-medium text-accent">{added} added</span>
							<label className="ml-auto flex cursor-pointer items-center gap-2 py-1">
								<input className="size-3.5 accent-accent" type="checkbox" data-testid="changes-only" checked={changesOnly} onChange={(event) => setChangesOnly(event.target.checked)} />
								Changes only
							</label>
						</>
					) : <span className="text-muted">{diff.changes.length ? "No differences in the lines compared." : "No text lines to compare."}</span>}
				</div>
				{rows.length > 0 && (
					<div key={`${first}/${second}/${changesOnly}`} className="min-h-0 overflow-auto border-y border-line bg-bg text-sm" data-testid="comparison-lines">
						<div className="sticky top-0 grid grid-cols-[5rem_5rem_1fr] border-b border-line bg-sunken py-1.5 text-center text-xs text-muted">
							<span>Original</span><span>Revised</span><span className="pl-7 text-left">Text</span>
						</div>
						{rows.map(({ left, right, kind }) => (
							<div key={JSON.stringify([left, right])} data-change={kind}
								className={cn("grid grid-cols-[5rem_5rem_1.75rem_minmax(0,1fr)] items-baseline py-2 pr-4",
									kind === "add" && "bg-accent/10", kind === "remove" && "bg-danger/10")}>
								<span className="text-center font-mono text-xs text-muted">{left?.line}</span>
								<span className="text-center font-mono text-xs text-muted">{right?.line}</span>
								<span className={cn("text-center font-mono font-semibold", kind === "add" ? "text-accent" : "text-danger")} aria-hidden="true">
									{kind === "add" ? "+" : kind === "remove" ? "−" : ""}
								</span>
								<span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
									{kind === "add" ? <ins className="font-medium text-accent no-underline">{right?.text}</ins> :
										kind === "remove" ? <del className="font-medium text-danger no-underline">{left?.text}</del> : left?.text}
								</span>
							</div>
						))}
					</div>
				)}
				<footer className="px-5 py-3 text-[0.84rem] text-muted">
					Only text read for this reply is compared. Blank lines and page headings are skipped.
					{diff.capped && " Showing the first 500 lines of each excerpt."}
				</footer>
			</div>
		</Modal>
	);
}
