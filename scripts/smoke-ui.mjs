#!/usr/bin/env node
/** Run the desktop smoke workflow with disposable chats, settings, files and clipboard. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { testProfile } from "../src/core/test-profile.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-window-")));
try {
	const mode = process.env.INHOUSE_SMOKE || "1";
	const workspace = join(root, "workspace");
	const data = join(root, "data");
	const trash = join(root, "trash");
	mkdirSync(trash);
	testProfile(root, mode === "setup")(data);
	mkdirSync(workspace);
	writeFileSync(join(workspace, "schedule.txt"), "Weekly meeting at 11 am.\n");
	const env = { ...process.env, INHOUSE_SMOKE: mode, INHOUSE_SMOKE_TRASH: trash, INHOUSE_DATA_DIR: data, INHOUSE_WORKSPACE: workspace };
	delete env.ELECTRON_RUN_AS_NODE;
	const result = spawnSync(electron, ["."], { env, stdio: "inherit", timeout: 900_000 });
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
