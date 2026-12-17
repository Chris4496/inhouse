import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadAccess } from "../access.ts";
import { resolveBuiltinToolPath } from "../paths.ts";
import { refusalFor } from "../protect.ts";
import { fileRevision } from "../read-cache.ts";
import { runDocumentTool } from "./bridge.ts";

const native = new Set([".docx", ".xlsx", ".pptx", ".pdf"]);
const binary = new Set([".doc", ".xls", ".ppt", ".xlsm", ".docm", ".pptm", ".xlsb", ".odt", ".odp", ".ods", ".zip", ".jpg", ".png", ".jpeg"]);
const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const parameters = Type.Object({
	path: Type.String({ minLength: 1, description: "Destination file including extension." }),
	content: Type.String({
		description: "Exact text. For .docx or .pdf use Markdown headings, bullets and tables. For .pptx use one # heading per slide. For .xlsx use CSV or a Markdown table, with optional # sheet names and formulas like =SUM(B2:B5).",
	}),
}, { additionalProperties: false });

interface Approval {
	path: string;
	revision?: string;
	hash: string;
}

async function render(content: string, extension: string, signal?: AbortSignal) {
	if (binary.has(extension)) throw new Error("Unsupported output format. Choose .docx, .xlsx, .pptx, .pdf or a text file.");
	if (!native.has(extension)) return { bytes: Buffer.from(content), summary: "Text matched after saving." };
	const work = await mkdtemp(join(tmpdir(), "inhouse-export-"));
	try {
		const source = join(work, "source.txt");
		const output = join(work, `output${extension}`);
		await writeFile(source, content, { mode: 0o600, signal });
		const summary = (await runDocumentTool("export", [source, output], signal)).trim();
		const bytes = await readFile(output, { signal });
		if (!bytes.length || !summary) throw new Error("Document verification failed.");
		return { bytes, summary };
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}

async function createNew(staged: string, path: string) {
	try {
		// Link is atomic and fails if a different process created the destination.
		await link(staged, path);
	} catch (error) {
		if (!["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		await copyFile(staged, path, constants.COPYFILE_EXCL);
	}
}

/** The access guard and this override share one-shot approvals inside each chat's extension. */
export function registerWriter(pi: ExtensionAPI) {
	const approvals = new Map<string, Approval>();
	pi.registerTool({
		name: "write",
		label: "Save",
		description: "Save and verify a text file or create a native Word, Excel, PowerPoint or PDF file. Replacing an existing file requires the user's confirmation.",
		parameters,
		executionMode: "sequential",
		async execute(id, params, signal, onUpdate, ctx) {
			const approval = approvals.get(id);
			approvals.delete(id);
			if (!approval || digest(params.content) !== approval.hash) throw new Error("No matching permission for this save.");
			const { path, revision } = approval;
			const check = () => {
				signal?.throwIfAborted();
				const access = loadAccess();
				if (access.answerNow || resolveBuiltinToolPath(params.path, ctx.cwd) !== path || refusalFor(path, access, { write: true, attachable: false })) {
					throw new Error("The destination or permission changed. No file saved.");
				}
			};
			check();
			const extension = extname(path).toLowerCase();
			if (native.has(extension)) onUpdate?.({ content: [{ type: "text", text: "Creating and checking the document…" }], details: {} });
			const { bytes, summary } = await render(params.content, extension, signal);
			check();
			await mkdir(dirname(path), { recursive: true });
			const staged = join(dirname(path), `.inhouse-${randomUUID()}.tmp`);
			const hash = digest(bytes);
			try {
				// Preserve existing permissions. An incomplete conversion never replaces the original.
				const mode = revision ? (await stat(path)).mode & 0o777 : 0o600;
				await writeFile(staged, bytes, { mode, flag: "wx", signal });
				check();
				if (revision) {
					if (await fileRevision(path) !== revision) throw new Error("The file changed after confirmation. No replacement was made.");
					check();
					await rename(staged, path);
				} else {
					await createNew(staged, path);
				}
			} finally {
				await rm(staged, { force: true });
			}
			if (digest(await readFile(path)) !== hash) throw new Error("The saved file did not match. Check it before using it.");
			return {
				content: [{ type: "text", text: `Saved ${basename(path)} in ${dirname(path)}. ${summary}` }],
				details: { path, verified: true, bytes: bytes.length, sha256: hash, verification: summary },
			};
		},
	});
	return {
		reset: () => approvals.clear(),
		approve: (id: string, path: string, revision: string | undefined, content: string) =>
			approvals.set(id, { path, revision, hash: digest(content) }),
	};
}
