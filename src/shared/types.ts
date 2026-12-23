/** Types shared by the supervisor, the Electron main process and the renderer. */

export type AppPlatform = "mac" | "windows" | "linux";

export interface WeightFile {
	repo: string;
	revision: string;
	file: string;
	size: number;
	sha256: string;
}

export interface CatalogModel {
	id: string;
	name: string;
	/** Tiers of one model share a family; the app offers the best tier the machine can run. */
	family: string;
	/** What the user sees in place of the model's name. */
	trait: "Smart" | "Fast";
	/** A short line under the trait, saying what that means in practice. */
	description: string;
	/** Offered as a choice, but never picked on the user's behalf. */
	optIn?: boolean;
	minRamGb: number;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	input: Array<"text" | "image">;
	weights: WeightFile;
	mmproj?: WeightFile;
}

export interface ModelSummary {
	id: string;
	name: string;
	trait: "Smart" | "Fast";
	description: string;
	downloadBytes: number;
	/** Tokens the model can hold in one conversation. */
	contextWindow: number;
}

/** A model the user can switch to. */
export interface ModelChoice extends ModelSummary {
	/** Its files are on this Mac already, so choosing it needs no download. */
	installed: boolean;
	minRamGb: number;
	vision: boolean;
	localBytes: number;
	sharedBytes: number;
	remainingBytes: number;
	damaged: boolean;
	/** Measured during replies on this device, excluding time to first token. */
	tokensPerSecond?: number;
}

export interface ModelStorage {
	models: ModelChoice[];
	localBytes: number;
	freeDiskBytes: number | null;
	memoryGiB: number;
}

export type ModelAction = "download" | "verify" | "repair" | "remove";
export type ModelTask = Extract<Status, { phase: "downloading" | "verifying" }>;

export type Status =
	| { phase: "checking" }
	| { phase: "needs-model"; model: ModelSummary; freeDiskBytes: number | null; remainingBytes: number }
	| { phase: "downloading"; model: ModelSummary; receivedBytes: number; totalBytes: number; bytesPerSecond: number }
	| { phase: "verifying"; model: ModelSummary }
	| { phase: "starting"; step: "engine" | "assistant"; model: ModelSummary }
	| { phase: "ready"; model: ModelSummary }
	| { phase: "error"; message: string; detail?: string };

/** Appearance: follow the system, or always light or dark. */
export type Theme = "system" | "light" | "dark";

export interface UpdateState {
	phase: "unavailable" | "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "error";
	version: string;
	next?: string;
	percent?: number;
}

export interface Settings {
	/** Check GitHub for signed releases and download them at startup. Opt-in and separate from Search. */
	autoUpdates: boolean;
	/** Folder the assistant may read and write, or null when no folder is open. */
	workspace: string | null;
	/** Web tools are opt-in. This choice survives restarts. */
	web: boolean;
	theme: Theme;
	/**
	 * The assistant may read and save files anywhere on the computer, not only
	 * in the workspace. Passwords, keys, app data and system files stay off limits.
	 */
	fullAccess: boolean;
	rememberFullAccess: boolean;
	/** Catalog id of the model in use. */
	model: string;
}

/** A conversation, as shown in the sidebar. */
export interface ChatSummary {
	/** Stable identifier for lists: the session file, or the live id until the chat has one. */
	key: string;
	/** Set while the chat has a running assistant process; needed to send to it. */
	id?: string;
	/** Session file, once the chat has been saved. */
	path?: string;
	title: string;
	/** Folder the chat is held in, or null when started without a folder. */
	cwd: string | null;
	modified: number;
	/** The assistant is working on a reply right now. */
	running: boolean;
	/** A reply arrived while the user was looking at another chat. */
	unread: boolean;
	waiting?: boolean;
	pinned?: boolean;
}

export interface HistoryPage {
	messages: unknown[];
	/** First user entry of this page, when an earlier page exists. */
	before?: string;
}

export interface ChatMatch {
	key: string;
	excerpt: string;
}

export interface ChatList {
	chats: ChatSummary[];
	/** Live id of the chat on screen. */
	foreground?: string;
	/** Folder of the chat on screen, or null when started without a folder. */
	foregroundCwd: string | null;
	/** Files explicitly granted in the active chat, independent of transcript text. */
	grants: string[];
}

export interface Snapshot {
	status: Status;
	settings: Settings;
	chats: ChatList;
	/** The window fills the screen, so the macOS window buttons are hidden. */
	fullscreen: boolean;
	platform: AppPlatform;
}

/** A dialog requested by the agent (pi's extension UI protocol). */
export type DialogRequest =
	| { id: string; method: "select"; title: string; options: string[] }
	| { id: string; method: "confirm"; title: string; message: string }
	| { id: string; method: "input"; title: string; placeholder?: string };

export type DialogResponse = { value: string } | { confirmed: boolean } | { cancelled: true };

/** Raw pi RPC event, forwarded to the renderer unchanged. */
export interface AgentEvent {
	type: string;
	[key: string]: unknown;
}

export interface AttachmentInfo {
	path: string;
	bytes?: number;
}

/** The API exposed to the renderer by the preload script. */
export interface DeskApi {
	getSnapshot(): Promise<Snapshot>;
	onStatus(listener: (status: Status) => void): () => void;
	onSettings(listener: (settings: Settings) => void): () => void;
	updateState(): Promise<UpdateState>;
	onUpdates(listener: (state: UpdateState) => void): () => void;
	setAutoUpdates(enabled: boolean): Promise<void>;
	checkUpdates(): Promise<void>;
	downloadUpdate(): Promise<void>;
	installUpdate(): Promise<void>;
	/** Events from every running chat, tagged with the chat's live id. */
	onAgentEvent(listener: (chatId: string, event: AgentEvent) => void): () => void;
	onChats(listener: (chats: ChatList) => void): () => void;
	onFullscreen(listener: (fullscreen: boolean) => void): () => void;
	downloadModel(): Promise<void>;
	cancelDownload(): Promise<void>;
	retry(): Promise<void>;
	/** The models this Mac can run. */
	listModels(): Promise<ModelChoice[]>;
	modelStorage(): Promise<ModelStorage>;
	manageModel(id: string, action: ModelAction): Promise<string>;
	onModelTask(listener: (task?: ModelTask) => void): () => void;
	/**
	 * Switches to another model, which restarts the engine: every chat is closed
	 * first. A model that is not on this Mac yet leads to the download screen.
	 */
	setModel(id: string): Promise<void>;

	/** Puts a fresh chat on screen. Chats that are still working keep running. */
	newChat(): Promise<void>;
	/**
	 * Puts a chat on screen, by its key, and returns its live id. `messages`
	 * (pi's AgentMessage objects) is set when the chat was loaded from disk, and
	 * null when it was already live.
	 */
	openChat(key: string): Promise<{ id: string; messages: unknown[] | null; before?: string }>;
	/**
	 * A saved chat's messages, read from disk without waiting for its assistant,
	 * to show while `openChat` is under way. Null when the chat is already live.
	 */
	previewChat(key: string): Promise<HistoryPage | null>;
	olderChat(key: string, before: string): Promise<HistoryPage>;
	searchChats(query: string): Promise<ChatMatch[]>;
	pinChat(key: string, value: boolean): Promise<void>;
	deleteChat(key: string): Promise<void>;
	renameChat(key: string, title: string): Promise<void>;
	prompt(chatId: string, text: string, files: string[]): Promise<void>;
	stop(chatId: string): Promise<void>;
	answerNow(chatId: string): Promise<void>;
	answerDialog(chatId: string, id: string, response: DialogResponse): Promise<void>;

	pickFiles(): Promise<string[]>;
	/** The path of a file dropped on the window; a message may then attach it. */
	pathForFile(file: File): string;
	chooseWorkspace(): Promise<void>;
	/** Switches to a folder used by an earlier chat, or clears the folder when null. */
	setWorkspace(path: string | null): Promise<void>;
	setWeb(enabled: boolean): Promise<void>;
	setTheme(theme: Theme): Promise<void>;
	/** Turning it on asks the user to confirm first. */
	setFullAccess(enabled: boolean, remember?: boolean): Promise<void>;
	openWorkspace(): Promise<void>;
	/** Opens a file the assistant can reach (a path may start with ~). Types that could run something are shown in Finder instead. */
	openFile(path: string, reveal?: boolean): Promise<void>;
	fileInfo(paths: string[]): Promise<AttachmentInfo[]>;
	copyText(text: string): Promise<void>;
}
