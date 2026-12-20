import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CloseIcon, Icon } from "./icons.tsx";
import { iconButton } from "./ui.ts";

// Limit the number of live DOM ranges. A one-letter query in a long chat can have millions of hits.
const MAX_MATCHES = 2000;
function matchesIn(element: HTMLElement, query: string) {
	const ranges: Range[] = [];
	const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
	const pattern = new RegExp(escaped, "giu");
	const nodes: { text: Text; offset: number }[] = [];
	let value = "";
	// Inline Markdown and source links split a single visible phrase between text nodes. Map
	// character positions back into that phrase, keeping separate paragraphs and cells apart.
	const flush = () => {
		let position = 0;
		for (const match of value.matchAll(pattern)) {
			if (ranges.length === MAX_MATCHES) return true;
			const start = match.index;
			const end = start + match[0].length;
			while ((nodes[position + 1]?.offset ?? Infinity) <= start) position++;
			const first = nodes[position];
			while ((nodes[position + 1]?.offset ?? Infinity) < end) position++;
			const last = nodes[position];
			if (!first || !last) continue;
			const range = new Range();
			range.setStart(first.text, start - first.offset);
			range.setEnd(last.text, end - last.offset);
			ranges.push(range);
		}
		nodes.length = 0;
		value = "";
		return false;
	};
	for (const message of element.querySelectorAll('[data-testid="user-message"] p, [data-testid="assistant-message"] .markdown')) {
		if (message.closest("[inert], details:not([open])")) continue;
		const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
		let block: Element | undefined;
		while (walker.nextNode()) {
			const text = walker.currentNode as Text;
			if (!text.length) continue;
			const next = text.parentElement?.closest("p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote") ?? message;
			if (block !== next && nodes.length && flush()) return { ranges, capped: true };
			block = next;
			nodes.push({ text, offset: value.length });
			value += text.data;
		}
		if (flush()) return { ranges, capped: true };
	}
	return { ranges, capped: false };
}

/** Native text ranges highlight visible message text without changing the Markdown or copy result. */
export function FindInChat(props: {
	scroller: RefObject<HTMLDivElement | null>;
	close(): void;
	loading: boolean;
	loadMore?(): Promise<void>;
}) {
	const { scroller, close, loading, loadMore } = props;
	const input = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [{ ranges, capped }, setResults] = useState({ ranges: [] as Range[], capped: false });
	const selection = useRef<Range>(undefined);
	const [index, setIndex] = useState(0);
	const needle = query.trim();
	const active = ranges[index];
	useLayoutEffect(() => { input.current?.focus(); }, []);
	useEffect(() => {
		if (!needle || !loadMore || capped) return;
		// Search the older pages only on demand, stopping immediately when the search closes.
		const timer = window.setTimeout(() => void loadMore(), 180);
		return () => window.clearTimeout(timer);
	}, [loadMore, needle, capped]);
	useLayoutEffect(() => { selection.current = active; }, [active]);
	useLayoutEffect(() => {
		const root = scroller.current;
		selection.current = undefined;
		if (!root || !needle) {
			setResults({ ranges: [], capped: false });
			setIndex(0);
			return;
		}
		let timer: number | undefined;
		const refresh = () => {
			timer = undefined;
			const result = matchesIn(root, needle);
			const previous = selection.current;
			const selected = previous && !previous.collapsed ? result.ranges.findIndex((r) => r.startContainer === previous.startContainer &&
				r.startOffset === previous.startOffset && r.endContainer === previous.endContainer && r.endOffset === previous.endOffset) : -1;
			if (selected >= 0 && previous) result.ranges[selected] = previous;
			setResults(result);
			setIndex(Math.max(0, selected));
			const highlight = new Highlight();
			for (const range of result.ranges) highlight.add(range);
			CSS.highlights.set("conversation-matches", highlight);
		};
		refresh();
		// Throttle scans during streaming. Expanding steps or a previously hidden reply changes the visible text too.
		const observer = new MutationObserver(() => {
			timer ??= window.setTimeout(refresh, 120);
		});
		observer.observe(root, { childList: true, characterData: true, subtree: true, attributeFilter: ["inert", "open"] });
		return () => {
			observer.disconnect();
			window.clearTimeout(timer);
			CSS.highlights.delete("conversation-matches");
		};
	}, [needle, scroller]);
	useEffect(() => {
		if (!active || !scroller.current) return;
		const container = scroller.current;
		const current = new Highlight(active);
		current.priority = 1;
		CSS.highlights.set("conversation-current", current);
		container.scrollTop += active.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientHeight * 0.4;
		return () => { CSS.highlights.delete("conversation-current"); };
	}, [active, scroller]);
	const move = (amount: number) => {
		if (ranges.length) setIndex((i) => (i + ranges.length + amount) % ranges.length);
	};
	return (
		<search className="flex items-center gap-1 border-b border-line bg-surface px-3 py-1.5 text-sm" data-testid="in-chat-search"
			id="find-in-chat" aria-label="Find in this chat"
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); close(); }
			}}>
			<input type="search" aria-label="Find in this chat" placeholder="Find in this chat" ref={input} className="min-w-0 flex-1 rounded-md bg-bg px-2.5 py-1.5" value={query}
				onChange={(event) => setQuery(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
				}} />
			<span className="mx-1.5 text-[0.84rem] whitespace-nowrap text-muted tabular-nums" role="status" title={capped ? "Narrow your search to see all matches" : undefined}>
				{needle && (loading || (loadMore && !capped) ? "Searching…" : ranges.length ? `${index + 1} / ${ranges.length}${capped ? "+" : ""}` : "No matches")}
			</span>
			<button type="button" className={iconButton} disabled={!ranges.length} aria-label="Previous match" title="Previous match (Shift+Enter)" onClick={() => move(-1)}>
				<Icon><path d="m3.5 10 4.5-4.5 4.5 4.5" /></Icon>
			</button>
			<button type="button" className={iconButton} disabled={!ranges.length} aria-label="Next match" title="Next match (Enter)" onClick={() => move(1)}>
				<Icon><path d="m3.5 6 4.5 4.5L12.5 6" /></Icon>
			</button>
			<span className="mx-0.5 h-4 w-px bg-line" />
			<button type="button" className={iconButton} aria-label="Close search" title="Close search (Esc)" onClick={close}><CloseIcon /></button>
		</search>
	);
}
