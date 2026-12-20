import { memo, type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform } from "../shared/types.ts";
import { runningLabel, Spinner, Steps, ToolRow, UserMessageBubble } from "./chat-elements.tsx";
import { Markdown, MessageMeta, Thought } from "./components.tsx";
import { Attachments } from "./composer.tsx";
import { activitySummary, collectSources, excerptLabel, laterFileChanges, readReference, type Reference, reviewFiles, sameFile, savedFiles, toolPath } from "./evidence.ts";
import { FindInChat } from "./find-in-chat.tsx";
import { AlertIcon, DisclosureIcon, EditIcon, RegenerateIcon } from "./icons.tsx";
import { Modal } from "./modal.tsx";
import { platformCopy } from "./platform.ts";
import { linkReferences, TurnEvidence } from "./sources.tsx";
import { canLaunch, GeneratedFiles } from "./file-results.tsx";
import { SourceModal } from "./source-view.tsx";
import { type ChatState, type Item, readableText, type ToolItem } from "./state.ts";
import { button, cn, messageAction, primaryButton } from "./ui.ts";

type UserItem = Extract<Item, { kind: "user" }>;
type AssistantItem = Extract<Item, { kind: "assistant" }>;
/** One line of a turn: an assistant message's reasoning, its text, or a tool step or notice. */
type Piece = { part: "thought" | "text"; item: AssistantItem } | { part: "other"; item: Exclude<Item, { kind: "user" | "assistant" }> };
interface Turn {
	key: string;
	user?: UserItem;
	/** What the assistant did before its closing reply: reasoning, tools, remarks along the way. */
	steps: Piece[];
	/** The closing reply, once it has started. */
	reply?: AssistantItem;
	/** Anything after the reply, such as "Stopped." */
	after: Piece[];
}

/**
 * Splits the conversation into turns, each a message from the user, the steps
 * the assistant took, and its closing reply: the last text with no tool call after it.
 */
function toTurns(items: Item[]): Turn[] {
	const turns: Turn[] = [];
	let user: UserItem | undefined;
	let pieces: Piece[] = [];
	const close = () => {
		if (user || pieces.length > 0) {
			let final = pieces.findLastIndex((piece) => piece.part === "text" && !piece.item.callsTool && readableText(piece.item.text) !== "");
			if (final !== -1 && pieces.slice(final + 1).some((piece) => piece.item.kind === "tool")) final = -1;
			const reply = pieces[final];
			turns.push({
				key: user?.id ?? pieces[0]?.item.id ?? "",
				user,
				steps: reply ? pieces.slice(0, final) : pieces,
				reply: reply?.part === "text" ? reply.item : undefined,
				after: reply ? pieces.slice(final + 1) : [],
			});
		}
		pieces = [];
	};
	for (const item of items) {
		if (item.kind === "user") {
			close();
			user = item;
		} else if (item.kind === "assistant") {
			if (item.thinking || item.thought) pieces.push({ part: "thought", item });
			if (readableText(item.text) || (!item.done && !item.thinking)) pieces.push({ part: "text", item });
		} else {
			pieces.push({ part: "other", item });
		}
	}
	close();
	return turns;
}

interface ConversationProps {
	chat: ChatState;
	workspace: string;
	platform: AppPlatform;
	locked: boolean;
	find: boolean;
	closeFind(): void;
	scroller: RefObject<HTMLDivElement | null>;
	pinned: RefObject<boolean>;
	loadEarlier(before: string): Promise<void>;
	resubmit(text: string, files: string[]): Promise<boolean>;
}

function Resubmit(props: {
	user: UserItem;
	label: string;
	changes: boolean;
	send: ConversationProps["resubmit"];
	close(): void;
}) {
	const [text, setText] = useState(props.user.text);
	const [files, setFiles] = useState(props.user.files);
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const confirm = async () => {
		if (pending || !text.trim()) return;
		setPending(true);
		if (await props.send(text, files)) props.close();
		else { setFailed(true); setPending(false); }
	};
	return (
		<Modal titleId="resubmit-title" testId="resubmit" className="max-w-[600px]" onDismiss={props.close}>
			<h2 id="resubmit-title" className="text-lg font-semibold">{props.label}</h2>
			<p className="my-3 text-sm text-muted">Send a new message in this chat. Earlier replies and your current draft stay in place.</p>
			{props.changes && <p className="mb-3 text-sm text-danger">The previous attempt included file changes. Review the request before running it again.</p>}
			{files.length > 0 && <div className="max-h-28 overflow-y-auto"><Attachments files={files} remove={(file) => setFiles(files.filter((f) => f !== file))} /></div>}
			<textarea className="max-h-[40vh] min-h-32 w-full rounded-lg border border-line bg-bg p-3" rows={5} aria-label="Edit message"
				value={text} disabled={pending} onChange={(event) => setText(event.target.value)} />
			{failed && <p className="text-sm text-danger" role="alert">Could not send. Check the attachments or try again.</p>}
			<div className="mt-3 flex justify-end gap-2">
				<button type="button" className={button} onClick={props.close}>Cancel</button>
				<button type="button" className={primaryButton} data-testid="resubmit-send" onClick={() => void confirm()} disabled={pending || !text.trim()}>Send</button>
			</div>
		</Modal>
	);
}

function samePieces(a: Piece[], b: Piece[]) {
	return a.length === b.length && a.every((piece, i) => piece.part === b[i]?.part && piece.item === b[i]?.item);
}

// Text deltas rebuild the steps array. Preserve the tool selection until a receipt changes,
// so merging excerpts and reviewing requested destinations run once per tool event.
function createToolSelector() {
	let previous: ToolItem[] = [];
	return (tools: ToolItem[]) => {
		if (previous.length !== tools.length || tools.some((tool, i) => tool !== previous[i])) previous = tools;
		return previous;
	};
}

// While a reply streams, completed turns keep their rendered Markdown, citations and source excerpts.
const TurnView = memo(function TurnView({ turn, platform, workspace, working, pending, locked, resubmit, later }: Pick<ConversationProps, "platform" | "workspace" | "locked" | "resubmit"> & {
	turn: Turn;
	later: ReadonlyMap<ToolItem, ToolItem>;
	working: boolean;
	pending: boolean;
}) {
	const { user, reply, steps } = turn;
	const [reference, show] = useState<Reference>();
	const [edit, setEdit] = useState<string>();
	const [openFailed, setOpenFailed] = useState(false);
	const selectTools = useMemo(createToolSelector, []);
	const tools = selectTools(steps.flatMap((piece) => piece.item.kind === "tool" ? [piece.item] : []));
	const sources = useMemo(() => collectSources(tools, workspace), [tools, workspace]);
	const reads = useMemo(() => {
		const entries = new Map<ToolItem, { ref: Reference; location: string }>();
		for (const step of tools) {
			if (step.name !== "read" || step.status !== "done") continue;
			const source = sources.find((s) => sameFile(s.path, toolPath(step, workspace), workspace));
			const ref = source && readReference(source, step);
			if (ref) entries.set(step, { ref, location: excerptLabel(ref.source) });
		}
		return entries;
	}, [tools, sources, workspace]);
	const files = useMemo(() => savedFiles(tools, workspace), [tools, workspace]);
	const activity = useMemo(() => activitySummary(tools, workspace, platformCopy(platform).trash), [tools, workspace, platform]);
	const progress = activity.completed ? `${activity.completed} ${activity.completed === 1 ? "step" : "steps"} completed` : "Working";
	const label = pending ? "Waiting for approval" : !tools.length ? "Activity" : working && !reply ? progress : activity.summary;
	const running = working && !pending && !reply && tools.findLast((step) => step.status === "running");
	const decorate = useCallback((root: HTMLElement) => linkReferences(root, sources, show), [sources]);
	const changes = tools.some((step) => step.name === "write" || step.name === "delete");
	const review = useMemo(() => reviewFiles(tools, workspace), [tools, workspace]);
	const onlyDeclined = review.declined > 0 && review.declined === review.problems.length;
	const unconfirmed = !working && changes && review.problems.length > 0;
	const failed = !reply || review.problems.length > 0 || [...steps, ...turn.after].some((piece) => piece.item.kind === "notice" && piece.item.tone === "error");
	const repeat = () => {
		if (!user) return;
		if (changes) setEdit(failed ? "Review and retry" : "Review and regenerate");
		else void resubmit(user.text, user.files);
	};
	const renderPiece = (piece: Piece) => {
		if (piece.part === "thought") {
			const item = piece.item;
			return <Thought text={item.thought} active={item.thinking} ms={item.thoughtMs} key={`${item.id}-thought`} />;
		}
		if (piece.part === "text") {
			const item = piece.item;
			const final = item === reply && item.done && !working;
			return (
				<div className="min-w-0" data-testid="assistant-message" key={item.id}>
					{readableText(item.text) ? <Markdown text={item.text} decorate={final && sources.length ? decorate : undefined} /> : <p className="text-muted">Writing…</p>}
				</div>
			);
		}
		if (piece.part !== "other") return null;
		const item = piece.item;
		if (item.kind === "tool") {
			const read = reads.get(item);
			return <ToolRow item={item} workspace={workspace} platform={platform} key={item.id} pending={pending}
				readLabel={read && !read.ref.source.url ? read.ref.source.label ?? read.ref.source.name : undefined}
				location={read?.location} onShowSource={read ? () => show(read.ref) : undefined}
				onOpenFile={!later.has(item) && files.some(({ item: saved, path }) => saved === item && canLaunch(path)) ? (path) => {
					setOpenFailed(false);
					void window.desk.openFile(path).catch(() => setOpenFailed(true));
				} : undefined} />;
		}
		return <p className={cn("text-[0.9rem]", item.tone === "error" ? "text-danger" : "text-muted")} key={item.id}>{item.text}</p>;
	};

	return (
		<article className="flex min-w-0 flex-col gap-2" data-testid="turn">
			{user && (
				<div className="flex max-w-[85%] flex-col gap-1 self-end" data-testid="user-message">
					<UserMessageBubble text={user.text} files={user.files} status={(file) => {
						const step = tools.findLast((item) => item.name === "read" && sameFile(toolPath(item, workspace), file, workspace));
						if (!step) return working ? "Attached" : "Not opened";
						if (step.status !== "done") return step.status === "running" ? "Reading…" : "Incomplete";
						const source = sources.find((item) => sameFile(item.path, file, workspace));
						if (source?.partial || source?.warnings.length) return "Partial";
						return source?.rows.some((row) => row.ocr) ? "Read · OCR" : "Read";
					}} />
					<div className="flex items-center justify-end gap-1 text-[0.8rem]">
						<MessageMeta time={user.time} text={user.text} align="end" />
						<button type="button" className={messageAction} disabled={locked} data-testid="edit-message" aria-label="Edit message"
							title="Edit message" onClick={() => setEdit("Edit and resend")}><EditIcon /></button>
					</div>
				</div>
			)}
			{steps.length === 1 && (steps[0]?.part === "thought" || steps[0]?.item.kind === "notice") ? renderPiece(steps[0]) : steps.length > 0 && (
				<Steps folded={reply !== undefined} working={working} issues={activity.issues} declined={activity.declined} pending={pending} label={label}
					current={running ? runningLabel(running, platform, workspace) : undefined}>
					{steps.map(renderPiece)}
				</Steps>
			)}
			{openFailed && <p className="text-sm text-danger" role="alert">This file could not be opened.</p>}
			{!working && review.problems.length > 0 && (
				<div role="status" data-testid="file-problems" className={cn("flex gap-2.5 rounded-xl border p-3.5 text-sm [overflow-wrap:anywhere]",
					onlyDeclined ? "border-line bg-surface" : "border-warning/25 bg-warning/5")}>
					{!onlyDeclined && <span className="mt-0.5 text-warning"><AlertIcon /></span>}
					<div className="min-w-0 space-y-1">
						{!onlyDeclined && <p className="font-semibold text-warning">File changes need attention</p>}
						{review.problems.map((problem) => <p key={problem}>{problem}</p>)}
					</div>
				</div>
			)}
			{reply && (unconfirmed ? (
				<details data-testid="unconfirmed-reply" className="group">
					<summary className="flex min-h-8 w-fit cursor-pointer list-none items-center gap-1.5 rounded text-sm text-muted hover:text-fg">
						<span className="inline-flex group-open:rotate-90"><DisclosureIcon /></span> Assistant reply{!onlyDeclined && (files.length > 0 ? " · some saves unconfirmed" : " · file changes unconfirmed")}
					</summary>
					{renderPiece({ part: "text", item: reply })}
					{reply.done && <MessageMeta time={reply.time} text={readableText(reply.text)} align="start" />}
				</details>
			) : renderPiece({ part: "text", item: reply }))}
			{turn.after.map(renderPiece)}
			<GeneratedFiles files={files} workspace={workspace} platform={platform} later={later} />
			<TurnEvidence sources={sources} tools={tools} workspace={workspace} working={working} attachments={user?.files ?? []} show={show} />
			{!working && ((reply?.done && !unconfirmed) || (user && failed && !onlyDeclined)) && (
				<div className="flex items-center gap-1 text-[0.8rem]">
					{reply?.done && !unconfirmed && <MessageMeta time={reply.time} text={readableText(reply.text)} align="start" />}
					{user && !onlyDeclined && (failed ?
						<button type="button" className={cn(button, "text-sm")} disabled={locked} data-testid="retry" onClick={repeat}>Retry</button> :
						<button type="button" className={messageAction} data-testid="regenerate" disabled={locked} aria-label="Regenerate"
							title={changes ? "Review and regenerate" : "Regenerate"} onClick={repeat}>
							<RegenerateIcon />
						</button>
					)}
				</div>
			)}
			{reference && <SourceModal reference={reference} platform={platform} close={() => show(undefined)} />}
			{edit && user && <Resubmit label={edit} user={user} changes={changes} send={resubmit} close={() => setEdit(undefined)} />}
		</article>
	);
}, (a, b) => a.platform === b.platform && a.workspace === b.workspace && a.locked === b.locked && a.later === b.later &&
	a.working === b.working && a.pending === b.pending && a.resubmit === b.resubmit && a.turn.user === b.turn.user && a.turn.reply === b.turn.reply &&
	samePieces(a.turn.steps, b.turn.steps) && samePieces(a.turn.after, b.turn.after));

export function Conversation({ chat, workspace, platform, locked, loadEarlier, resubmit, scroller, pinned, find, closeFind }: ConversationProps) {
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState(false);
	const anchor = useRef<{ height: number; top: number }>(undefined);
	const visible = useMemo(() => chat.items.filter((item) => item.kind !== "assistant" || readableText(item.text) || item.thought || !item.done), [chat.items]);
	const last = visible.at(-1);
	const waiting = chat.busy && !chat.dialog && (!last || last.kind === "user" || (last.kind === "tool" && last.status !== "running"));
	const turns = useMemo(() => toTurns(visible), [visible]);
	const selectChanges = useMemo(createToolSelector, []);
	const changes = selectChanges(visible.filter((item): item is ToolItem => item.kind === "tool" && (item.name === "write" || item.name === "delete")));
	const later = useMemo(() => laterFileChanges(changes, workspace), [changes, workspace]);
	const earlier = useCallback(async () => {
		const element = scroller.current;
		if (!chat.before || !element || loading) return;
		setLoading(true);
		setError(false);
		pinned.current = false;
		anchor.current = { height: element.scrollHeight, top: element.scrollTop };
		try { await loadEarlier(chat.before); } catch { setError(true); anchor.current = undefined; }
		finally { setLoading(false); }
	}, [chat.before, loading, loadEarlier, pinned, scroller]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: restore the previous first visible message after a page is prepended
	useLayoutEffect(() => {
		const element = scroller.current;
		if (!anchor.current || !element) return;
		element.scrollTop = anchor.current.top + element.scrollHeight - anchor.current.height;
		anchor.current = undefined;
	}, [chat.before, scroller]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			{find && <FindInChat scroller={scroller} close={closeFind} loadMore={chat.before && !loading && !error ? earlier : undefined} loading={loading} />}
			<div className="relative min-h-0 flex-1">
				<div className="h-full scroll-pt-9 scroll-pb-6 overflow-y-auto px-[calc(1.5rem-var(--scrollbar-size))] pt-8 pb-2 [scrollbar-gutter:stable_both-edges]" ref={scroller}>
					<div className="mx-auto flex max-w-[720px] flex-col gap-5 pb-8" data-testid="thread">
						{chat.before && <button type="button" className={cn(button, "self-center text-sm")} onClick={() => void earlier()} disabled={loading} data-testid="earlier">
							{loading ? "Loading…" : "Load earlier messages"}
						</button>}
						{error && <p role="alert" className="text-sm text-danger">Could not load earlier messages. Try reopening the chat.</p>}
						{turns.map((turn, index) => (
							<TurnView key={turn.key} turn={turn} platform={platform} workspace={workspace} locked={locked} later={later}
								pending={chat.dialog?.method === "confirm" && index === turns.length - 1}
								working={chat.busy && index === turns.length - 1} resubmit={resubmit} />
						))}
						{(waiting || chat.activity) && <p className="text-muted"><Spinner /> {chat.activity ?? "Working…"}</p>}
					</div>
				</div>
				<div className="pointer-events-none absolute top-0 right-2.5 left-0 h-5 bg-linear-to-b from-bg via-bg/65 to-transparent" data-testid="fade-top" />
				<div className="pointer-events-none absolute right-2.5 bottom-0 left-0 h-5 bg-linear-to-t from-bg/80 to-transparent" data-testid="fade" />
			</div>
		</div>
	);
}
