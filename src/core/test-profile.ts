/** Isolated agent home for smoke tests and benchmarks. Resolve existing model caches before changing HOME. */
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function disposableTrash(root: string): { INHOUSE_TEST_TRASH: string } {
	const trash = join(root, "trash");
	mkdirSync(trash, { recursive: true });
	return { INHOUSE_TEST_TRASH: trash };
}

export function testProfile(root: string, empty = false) {
	const realHome = homedir();
	const models = process.platform === "win32" ? join(process.env.APPDATA ?? join(realHome, "AppData", "Roaming"), "Inhouse", "models")
		: process.platform === "darwin" ? join(realHome, "Library", "Application Support", "Inhouse", "models")
		: join(process.env.XDG_CONFIG_HOME ?? join(realHome, ".config"), "Inhouse", "models");
	process.env.HF_HUB_CACHE = empty ? join(root, "empty-cache")
		: process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(realHome, ".cache", "huggingface"), "hub");
	process.env.HOME = join(root, "home");
	if (process.platform === "win32") process.env.USERPROFILE = process.env.HOME;
	mkdirSync(join(root, "home", ".Trash"), { recursive: true });
	return (dataDir: string) => {
		mkdirSync(dataDir, { recursive: true });
		// These drivers never download, remove or repair weights.
		if (!empty && existsSync(models)) symlinkSync(models, join(dataDir, "models"), process.platform === "win32" ? "junction" : "dir");
	};
}
