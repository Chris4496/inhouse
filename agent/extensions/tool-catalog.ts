interface AppTool {
	name: string;
	access: "file" | "file-or-web" | "web" | "dialog" | "local";
	change?: "write" | "trash";
	pathResolver?: "builtin";
	listing?: true;
	extension?: string;
	description: string;
	fullDescription?: string;
	noFolderDescription?: string;
	noFolderFullDescription?: string;
}

export interface ToolAccess {
	web: boolean;
	roots: string[];
	files: string[];
	full: boolean;
}

export const TOOL_CATALOG: readonly AppTool[] = [
	{
		name: "read", access: "file-or-web", extension: "enhanced-read.ts",
		description: "Read a file, attachment, folder or URL. Add query to find a passage. Repeat the same read only if it offers more.",
		noFolderDescription: "Read an attachment or URL. Add query to find a passage. Repeat the same read only if it offers more.",
	},
	{
		name: "grep", access: "file", pathResolver: "builtin", extension: "grep.ts",
		description: "Search across text files in the shared folder. For attachments and documents use read with query.",
		fullDescription: "Search across text files. For documents use read with query.",
		noFolderFullDescription: "Search across text files. Pass a full path (for example starting with ~/). For documents use read with query.",
	},
	{
		name: "find", access: "file", pathResolver: "builtin", listing: true,
		description: "Find files by name or pattern in the shared folder.",
		fullDescription: "Find files by name or pattern. Without a path, search in the shared folder.",
		noFolderFullDescription: "Find files by name or pattern. Pass a full path (for example starting with ~/).",
	},
	{
		name: "ls", access: "file", listing: true, extension: "list.ts",
		description: 'List a folder by name, or use sort "newest" or "oldest" for date order.',
		noFolderFullDescription: 'List a folder by full path (for example starting with ~/), or use sort "newest" or "oldest" for date order.',
	},
	{
		name: "write", access: "file", change: "write", pathResolver: "builtin",
		description: "Save a file in the shared folder. Text, .docx, .xlsx, .pptx and .pdf supported. Only save when requested. Replacing needs confirmation.",
		fullDescription: "Save in the shared folder unless the user names another place. Text, .docx, .xlsx, .pptx and .pdf supported. Only save when requested. Replacing needs confirmation.",
		noFolderFullDescription: "Save a file at a full path (for example under ~/Documents). Text, .docx, .xlsx, .pptx and .pdf supported. Only save when requested. Replacing needs confirmation.",
	},
	{
		name: "delete", access: "file", change: "trash",
		description: "Move a file or folder to the Trash. Use only when the user asks to delete it. Every delete needs confirmation.",
	},
	{
		name: "search", access: "web", extension: "web-search/index.ts",
		description: "Search the web for links and snippets. Use read to open a source page.",
	},
	{
		name: "calculate", access: "local", extension: "calculate.ts",
		description: "Evaluate arithmetic expressions and aggregations (sum, avg, min, max, round, abs, sqrt, count) accurately.",
	},
	{
		name: "ask", access: "dialog", extension: "ask.ts",
		description: "Ask the user when a decision is needed to continue.",
	},
];

export function toolsFor(access: ToolAccess): AppTool[] {
	const canReachFiles = access.roots.length > 0 || access.full;
	return TOOL_CATALOG.filter((tool) => {
		if (tool.access === "web") return access.web;
		if (tool.access === "file") return canReachFiles;
		if (tool.access === "file-or-web") return canReachFiles || access.web || access.files.length > 0;
		return true;
	});
}

export function toolDescription(tool: AppTool, access: ToolAccess): string {
	if (access.roots.length > 0) return access.full ? (tool.fullDescription ?? tool.description) : tool.description;
	if (access.full) return tool.noFolderFullDescription ?? tool.fullDescription ?? tool.description;
	return tool.noFolderDescription ?? tool.description;
}
