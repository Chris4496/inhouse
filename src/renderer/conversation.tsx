import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform } from "../shared/types.ts";
import { Spinner, Steps, ToolRow, UserMessageBubble } from "./chat-elements.tsx";
import { Markdown, MessageMeta, readableText, Thought } from "./components.tsx";
import { Attachments } from "./composer.tsx";
import { collectSources, type Reference, reviewFiles, toolPath } from "./evidence.ts";
import { FindInChat } from "./find-in-chat.tsx";
import { Modal } from "./modal.tsx";
import { GeneratedFiles, linkReferences, SourceModal, TurnEvidence } from "./sources.tsx";
import type { ChatState, Item } from "./state.ts";
import { button, cn, ghostButton, primaryButton } from "./ui.ts";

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

/**
 * The one line the steps fold into, such as "Used 3 tools". It never starts
 * with "Thought", so it reads apart from the reasoning lines inside it.
 */
function stepsLabel(steps: Piece[]): string {
	const tools = steps.filter((piece) => piece.item.kind === "tool").length;
	if (tools > 0) return `Used ${tools} ${tools === 1 ? "tool" : "tools"}`;
	const thoughts = steps.filter((piece) => piece.part === "thought").length;
	return thoughts > 1 ? `Reasoned in ${thoughts} parts` : "Show steps";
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
			{files.length > 0 && <Attachments files={files} remove={(file) => setFiles(files.filter((f) => f !== file))} />}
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

// While a reply streams, completed turns keep their rendered Markdown, citations and source excerpts.
const TurnView = memo(function TurnView({ turn, platform, workspace, working, locked, resubmit }: Pick<ConversationProps, "platform" | "workspace" | "locked" | "resubmit"> & {
	turn: Turn;
	working: boolean;
}) {
	const { user, reply, steps } = turn;
	const [reference, show] = useState<Reference>();
	const [edit, setEdit] = useState<string>();
	const [openFailed, setOpenFailed] = useState(false);
	const tools = useMemo(() => steps.flatMap((piece) => piece.item.kind === "tool" ? [piece.item] : []), [steps]);
	const sources = useMemo(() => collectSources(tools, workspace), [tools, workspace]);
	const decorate = useCallback((root: HTMLElement) => linkReferences(root, sources, show), [sources]);
	const changes = tools.some((step) => step.name === "write" || step.name === "delete");
	const review = useMemo(() => reviewFiles(user?.text ?? "", tools, workspace), [user, tools, workspace]);
	const unconfirmed = !working && changes && review.problems.length > 0 &&
		((review.requested > 0 && !review.saved) || !tools.some((step) => step.status === "done" && (step.name === "write" || step.name === "delete")));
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
				<div className="flex max-w-full min-w-0 flex-col gap-1.5" data-testid="assistant-message" key={item.id}>
					{readableText(item.text) ? <Markdown text={item.text} decorate={final && sources.length ? decorate : undefined} /> : <p className="text-muted">Writing…</p>}
					{final && (
						<div className="flex items-center gap-1 text-[0.8rem]">
							<MessageMeta time={item.time} text={readableText(item.text)} align="start" />
							{user && !failed && <button type="button" className={ghostButton} data-testid="regenerate" disabled={locked} title="Send the request again in this chat" onClick={repeat}>Regenerate</button>}
						</div>
					)}
				</div>
			);
		}
		if (piece.part !== "other") return null;
		const item = piece.item;
		if (item.kind === "tool") return <ToolRow item={item} workspace={workspace} platform={platform} key={item.id}
			onOpenFile={(path) => void window.desk.openFile(path).catch(() => setOpenFailed(true))} />;
		return <p className={cn("text-[0.9rem]", item.tone === "error" ? "text-danger" : "text-muted")} key={item.id}>{item.text}</p>;
	};

	return (
		<article className="flex min-w-0 flex-col gap-2" data-testid="turn">
			{user && (
				<div className="flex max-w-[85%] flex-col gap-1 self-end" data-testid="user-message">
					<UserMessageBubble text={user.text} files={user.files} status={(file) => {
						const step = tools.findLast((item) => item.name === "read" && toolPath(item, workspace) === file);
						if (!step) return working ? "Attached" : "Not opened";
						if (step.status !== "done") return step.status === "running" ? "Reading…" : "Incomplete";
						return step.warning ? "Partial" : step.excerpt?.includes("(OCR)") ? "Read · OCR" : "Read";
					}} />
					<div className="flex items-center justify-end gap-1 text-[0.8rem]">
						<button type="button" className={ghostButton} disabled={locked} data-testid="edit-message" onClick={() => setEdit("Edit and resend")}>Edit</button>
						<MessageMeta time={user.time} text={user.text} align="end" />
					</div>
				</div>
			)}
			{steps.length === 1 && steps[0]?.part === "thought" ? renderPiece(steps[0]) : steps.length > 0 && (
				<Steps folded={reply !== undefined} label={stepsLabel(steps)}>
					{steps.map(renderPiece)}
				</Steps>
			)}
			{openFailed && <p className="text-sm text-danger" role="alert">This file could not be opened.</p>}
			{working && review.requested > 1 && (
				<p role="status" className="text-sm text-muted">{review.saved} of {review.requested} requested files saved</p>
			)}
			{!working && review.problems.length > 0 && (
				<div role="status" data-testid="file-problems" className="rounded-lg border border-line bg-surface p-3 text-sm text-danger [overflow-wrap:anywhere]">
					<p className="font-semibold">File changes need attention</p>
					{review.problems.map((problem) => <p key={problem}>{problem}</p>)}
				</div>
			)}
			{reply && (unconfirmed ? (
				<details data-testid="unconfirmed-reply">
					<summary className="cursor-pointer text-sm text-muted hover:text-fg">Show assistant reply · file changes unconfirmed</summary>
					{renderPiece({ part: "text", item: reply })}
				</details>
			) : renderPiece({ part: "text", item: reply }))}
			{turn.after.map(renderPiece)}
			<GeneratedFiles tools={tools} workspace={workspace} platform={platform} />
			<TurnEvidence sources={sources} tools={tools} workspace={workspace} working={working} attachments={user?.files ?? []} show={show} />
			{!working && user && failed && <button type="button" className={cn(button, "self-start text-sm")} disabled={locked} data-testid="retry" onClick={repeat}>Retry</button>}
			{reference && <SourceModal reference={reference} platform={platform} close={() => show(undefined)} />}
			{edit && user && <Resubmit label={edit} user={user} changes={changes} send={resubmit} close={() => setEdit(undefined)} />}
		</article>
	);
}, (a, b) => a.platform === b.platform && a.workspace === b.workspace && a.locked === b.locked &&
	a.working === b.working && a.resubmit === b.resubmit && a.turn.user === b.turn.user && a.turn.reply === b.turn.reply &&
	samePieces(a.turn.steps, b.turn.steps) && samePieces(a.turn.after, b.turn.after));

export function Conversation({ chat, workspace, platform, locked, loadEarlier, resubmit, scroller, pinned, find, closeFind }: ConversationProps) {
	const [jump, setJump] = useState(false);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState(false);
	const anchor = useRef<{ height: number; top: number }>(undefined);
	const visible = useMemo(() => chat.items.filter((item) => item.kind !== "assistant" || readableText(item.text) || item.thought || !item.done), [chat.items]);
	const last = visible.at(-1);
	const waiting = chat.busy && !chat.dialog && (!last || last.kind === "user" || (last.kind === "tool" && last.status !== "running"));
	const turns = useMemo(() => toTurns(visible), [visible]);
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
	useEffect(() => {
		if (chat.busy && pinned.current) setJump(false);
	}, [chat.busy, pinned]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			{find && <FindInChat scroller={scroller} close={closeFind} loadMore={chat.before && !loading && !error ? earlier : undefined} loading={loading} />}
			<div className="relative min-h-0 flex-1">
				<div className="h-full overflow-y-auto px-6 pt-8 pb-2" ref={scroller}
					onScroll={(event) => {
						const element = event.currentTarget;
						pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
						setJump(!pinned.current);
					}}>
					<div className="mx-auto flex max-w-[720px] flex-col gap-5 pb-8" data-testid="thread">
						{chat.before && <button type="button" className={cn(button, "self-center text-sm")} onClick={() => void earlier()} disabled={loading} data-testid="earlier">
							{loading ? "Loading…" : "Load earlier messages"}
						</button>}
						{error && <p role="alert" className="text-sm text-danger">Could not load earlier messages. Try reopening the chat.</p>}
						{turns.map((turn, index) => (
							<TurnView key={turn.key} turn={turn} platform={platform} workspace={workspace} locked={locked}
								working={chat.busy && index === turns.length - 1} resubmit={resubmit} />
						))}
						{(waiting || chat.activity) && <p className="text-muted"><Spinner /> {chat.activity ?? "Working…"}</p>}
					</div>
				</div>
				<div className="pointer-events-none absolute top-0 right-2.5 left-0 h-10 bg-linear-to-b from-bg via-bg/70 to-transparent" data-testid="fade-top" />
				<div className="pointer-events-none absolute right-2.5 bottom-0 left-0 h-5 bg-linear-to-t from-bg/80 to-transparent" data-testid="fade" />
				{jump && (
					<button type="button" data-testid="jump-to-bottom" className={cn(button, "absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full text-sm shadow-card")}
						onClick={() => {
							pinned.current = true;
							if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
						}}>↓ Latest message</button>
				)}
			</div>
		</div>
	);
}
