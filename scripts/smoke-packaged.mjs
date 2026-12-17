#!/usr/bin/env node
/** Boot a real packaged build in an empty profile. Never touches a user's model cache or downloads weights. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { load } from "js-yaml";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const windows = process.platform === "win32";
if (!windows && process.platform !== "darwin") throw new Error("Run packaged smoke tests on macOS or Windows.");
const output = resolve(process.argv.slice(2).find((arg) => arg !== "--dir") ?? "release");
const app = join(output, windows ? "win-unpacked" : "mac-arm64/Inhouse.app/Contents");
const executable = join(app, windows ? "Inhouse.exe" : "MacOS/Inhouse");
const resources = join(app, windows ? "resources" : "Resources");
const runtime = join(resources, "runtime");
const profile = mkdtempSync(join(tmpdir(), "inhouse-packaged-"));
try {
	const env = {
		...process.env, INHOUSE_PACKAGED_SMOKE: "1", INHOUSE_DATA_DIR: join(profile, "profile"),
		INHOUSE_WORKSPACE: join(profile, "workspace"), HF_HUB_CACHE: join(profile, "empty-cache"),
	};
	for (const key of ["ELECTRON_RUN_AS_NODE", "INHOUSE_RUNTIME", "INHOUSE_MODEL", "INHOUSE_SMOKE", "NODE_OPTIONS"]) delete env[key];
	mkdirSync(env.INHOUSE_DATA_DIR);
	mkdirSync(env.INHOUSE_WORKSPACE);
	const run = (command, args, overrides = {}) => execFileSync(command, args, {
		cwd: profile, env: { ...env, ...overrides }, windowsHide: true, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	});
	assert.ok(existsSync(executable), `Build missing at ${executable}`);
	// electron-builder writes updater metadata for installer targets, not --dir builds.
	if (!process.argv.includes("--dir") || process.env.INHOUSE_SIGNED_BUILD === "1") {
		const feed = load(readFileSync(join(resources, "app-update.yml"), "utf8"));
		assert.equal(feed.provider, "github");
		assert.equal(feed.owner, "Chris4496");
		assert.equal(feed.repo, "inhouse");
		if (windows && process.env.INHOUSE_SIGNED_BUILD === "1") assert.ok(feed.publisherName?.length);
		const manifest = load(readFileSync(join(output, windows ? "latest.yml" : "latest-mac.yml"), "utf8"));
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.equal(manifest.version, pkg.version);
		for (const suffix of windows ? [".exe"] : [".zip", ".dmg"]) {
			const artifact = manifest.files.find((item) => item.url.endsWith(suffix));
			assert.ok(artifact, `Release manifest must contain ${suffix}`);
			const name = decodeURIComponent(artifact.url);
			assert.equal(name, basename(name));
			const path = join(output, name);
			assert.equal(statSync(path).size, artifact.size);
			assert.ok(statSync(`${path}.blockmap`).size > 0);
			const hash = createHash("sha512");
			for await (const chunk of createReadStream(path)) hash.update(chunk);
			assert.equal(hash.digest("base64"), artifact.sha512, `Release checksum mismatch for ${name}`);
		}
		console.log("PASS packaged feed, release manifest, installer checksums and blockmaps");
	}
	const python = join(runtime, "python", windows ? "python.exe" : "bin/python3");
	run(python, ["-I", "-B", "-X", "utf8", "-c", "import docx, pptx, openpyxl, reportlab, pypdfium2, markitdown"]);
	for (const file of ["agent/extensions/documents/export.py", "agent/extensions/documents/extract.py", "agent/extensions/guard.ts"]) {
		assert.ok(existsSync(join(runtime, file)), `Missing ${file}`);
	}
	for (const file of ["bin/fd", "bin/rg", "llama/llama-server"]) run(join(runtime, file + (windows ? ".exe" : "")), ["--version"]);
	const node = windows ? executable : join(app, "Frameworks/Inhouse Helper.app/Contents/MacOS/Inhouse Helper");
	run(node, ["-e", "require('node:module').createRequire(process.argv[1]).resolve('jiti')", join(runtime, "agent/package.json")], { ELECTRON_RUN_AS_NODE: "1" });
	console.log("PASS packaged engine, helpers, offline document libraries");
	const outputText = run(executable, [`--user-data-dir=${env.INHOUSE_DATA_DIR}`]);
	if (!windows) assert.match(outputText, /PASS packaged setup screen and preload/);
	const boot = JSON.parse(readFileSync(join(env.INHOUSE_DATA_DIR, "packaged-smoke.json"), "utf8"));
	assert.equal(boot.phase, process.env.INHOUSE_SIGNED_BUILD === "1" ? "idle" : "unavailable");
	assert.ok(existsSync(join(env.INHOUSE_DATA_DIR, "models")), "The packaged app must check an isolated model directory.");
	console.log("PASS first-run app and preload in a clean profile");
} catch (error) {
	if (error.stderr) console.error(String(error.stderr).slice(-1400));
	throw error;
} finally {
	rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
