#!/usr/bin/env node
/**
 * Assembles build/runtime: everything the app needs besides the model weights.
 *
 *   build/runtime/
 *     agent/    pi (built from a clean clone of pi-slm) + extensions
 *     llama/    llama-server and its dylibs (pinned llama.cpp release)
 *     python/   standalone CPython with markitdown and ddgs installed
 *     bin/      fd and rg for pi's find/grep tools, and the OCR helper
 *
 * pi is built from a clone so the pi-slm working tree is never modified and
 * the packaged agent always matches a commit.
 *
 * Usage: node scripts/bundle-runtime.mjs [--only agent,llama,python,bin,extensions] [--force]
 * Env:   PI_SLM_REPO (default ../pi-slm), PI_SLM_REF (default HEAD)
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(ROOT, ".cache");
const RUNTIME = join(ROOT, "build", "runtime");
const PI_SLM_REPO = process.env.PI_SLM_REPO ?? resolve(ROOT, "..", "pi-slm");
const PI_SLM_REF = process.env.PI_SLM_REF ?? "HEAD";

const PLATFORM = `${process.platform}-${process.arch}`;
if (PLATFORM !== "darwin-arm64") {
	throw new Error(`Only darwin-arm64 is supported so far (this is ${PLATFORM}).`);
}

const LLAMA = {
	tag: "b11552",
	asset: "llama-b11552-bin-macos-arm64.tar.gz",
	sha256: "f4b33fe40d098033fb1a19a8a4a84383c4ca84c37b6a60d9f9a253f349b48c07",
};
const PYTHON_VERSION = "3.12";
const TOOLS = [
	{
		name: "fd",
		url: "https://github.com/sharkdp/fd/releases/download/v10.5.0/fd-v10.5.0-aarch64-apple-darwin.tar.gz",
		sha256: "b67e1836c468e42e411984b56e52fa7abec08c2bd22c867398e7cc134aac5e12",
	},
	{
		name: "rg",
		url: "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-apple-darwin.tar.gz",
		sha256: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
	},
];
const PI_PACKAGES = ["ai", "tui", "agent", "coding-agent"];

const args = process.argv.slice(2);
const force = args.includes("--force");
const onlyIndex = args.indexOf("--only");
const only = onlyIndex >= 0 ? new Set(args[onlyIndex + 1].split(",")) : undefined;
const wants = (step) => !only || only.has(step);

function run(command, commandArgs, options = {}) {
	console.log(`$ ${command} ${commandArgs.join(" ")}`);
	const result = spawnSync(command, commandArgs, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		encoding: "utf8",
		stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
	});
	if (result.status !== 0) {
		throw new Error(`Command failed (${result.status}): ${command} ${commandArgs.join(" ")}`);
	}
	return result.stdout ?? "";
}

function sha256(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function download(url, destination) {
	for (let attempt = 1; ; attempt++) {
		console.log(`Downloading ${url}`);
		try {
			const response = await fetch(url, { redirect: "follow" });
			if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
			writeFileSync(destination, Buffer.from(await response.arrayBuffer()));
			return;
		} catch (error) {
			if (attempt === 4) throw error;
			console.warn(`  attempt ${attempt} failed (${error.message}); retrying`);
		}
	}
}

/** Downloads once into .cache and refuses to continue unless the bytes match the pinned hash. */
async function fetchPinned(url, expectedSha256) {
	mkdirSync(CACHE, { recursive: true });
	const file = join(CACHE, url.split("/").pop());
	if (!existsSync(file) || sha256(file) !== expectedSha256) await download(url, file);
	const actual = sha256(file);
	if (actual !== expectedSha256) {
		rmSync(file);
		throw new Error(`Checksum mismatch for ${url}\n  expected ${expectedSha256}\n  actual   ${actual}`);
	}
	return file;
}

function freshDir(directory) {
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	return directory;
}

function findFile(directory, name) {
	for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
		if (entry.isFile() && entry.name === name) return join(entry.parentPath, entry.name);
	}
	throw new Error(`${name} not found under ${directory}`);
}

function clonePiSlm() {
	const clone = join(CACHE, "pi-slm");
	const commit = run("git", ["-C", PI_SLM_REPO, "rev-parse", PI_SLM_REF], { capture: true }).trim();
	const marker = join(clone, ".pi-desk-built");
	if (!force && existsSync(marker) && readFileSync(marker, "utf8").trim() === commit) {
		console.log(`pi-slm ${commit.slice(0, 8)} already built`);
		return { clone, commit };
	}
	const dirty = run("git", ["-C", PI_SLM_REPO, "status", "--porcelain"], { capture: true }).trim();
	if (dirty) console.warn(`Warning: pi-slm has uncommitted changes; only commit ${commit.slice(0, 8)} is bundled.`);

	rmSync(clone, { recursive: true, force: true });
	mkdirSync(CACHE, { recursive: true });
	run("git", ["clone", "--quiet", "--no-hardlinks", PI_SLM_REPO, clone]);
	run("git", ["-C", clone, "checkout", "--quiet", "--detach", commit]);
	run("npm", ["ci", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: clone });
	for (const pkg of PI_PACKAGES) {
		const cwd = join(clone, "packages", pkg);
		// pi-ai's build script first regenerates its model catalogs from live
		// provider APIs, which no longer matches the commit. Compile what is committed.
		if (pkg === "ai") run(join(clone, "node_modules", ".bin", "tsgo"), ["-p", "tsconfig.build.json"], { cwd });
		else run("npm", ["run", "build"], { cwd });
	}
	writeFileSync(marker, `${commit}\n`);
	return { clone, commit };
}

function bundleAgent() {
	const { clone, commit } = clonePiSlm();
	const agentDir = freshDir(join(RUNTIME, "agent"));
	const tarballDir = freshDir(join(CACHE, "tarballs"));

	const dependencies = {};
	for (const pkg of PI_PACKAGES) {
		const packed = JSON.parse(
			run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", tarballDir], {
				cwd: join(clone, "packages", pkg),
				capture: true,
			}),
		)[0];
		dependencies[packed.name] = `file:${relative(agentDir, join(tarballDir, packed.filename))}`;
	}
	// web-search's own dependencies; resolved from the agent's node_modules.
	const webSearchPackage = JSON.parse(
		readFileSync(join(clone, ".pi", "extensions", "web-search", "package.json"), "utf8"),
	);
	// `overrides` pins the pi packages to the fork's tarballs; without it npm
	// would pull the upstream releases named in the shrinkwrap.
	writeFileSync(
		join(agentDir, "package.json"),
		`${JSON.stringify(
			{
				private: true,
				type: "module",
				piSlmCommit: commit,
				dependencies: { ...dependencies, ...webSearchPackage.dependencies },
				overrides: dependencies,
			},
			undefined,
			"\t",
		)}\n`,
	);
	run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: agentDir });
	bundleExtensions();
}

function bundleExtensions() {
	const clone = join(CACHE, "pi-slm");
	if (!existsSync(clone)) throw new Error("Run the agent step first.");
	const target = freshDir(join(RUNTIME, "agent", "extensions"));
	cpSync(join(ROOT, "agent", "extensions"), target, { recursive: true });
	const webSearch = join(target, "web-search");
	mkdirSync(webSearch);
	for (const file of ["index.ts", "ddgs_bridge.py"]) {
		cpSync(join(clone, ".pi", "extensions", "web-search", file), join(webSearch, file));
	}
}

async function bundleLlama() {
	const archive = await fetchPinned(
		`https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA.tag}/${LLAMA.asset}`,
		LLAMA.sha256,
	);
	const extracted = freshDir(join(CACHE, "llama-extract"));
	run("tar", ["-xzf", archive, "-C", extracted]);
	const sourceDir = dirname(findFile(extracted, "llama-server"));
	const target = freshDir(join(RUNTIME, "llama"));
	for (const entry of readdirSync(sourceDir)) {
		if (entry === "llama-server" || entry.endsWith(".dylib")) {
			cpSync(join(sourceDir, entry), join(target, entry), { verbatimSymlinks: true });
		}
	}
	const license = readdirSync(sourceDir).find((entry) => entry.toUpperCase().startsWith("LICENSE"));
	if (license) cpSync(join(sourceDir, license), join(target, license), { recursive: true });
	writeFileSync(join(target, "VERSION"), `${LLAMA.tag}\n`);
	run(join(target, "llama-server"), ["--version"]);
}

function bundlePython() {
	const clone = join(CACHE, "pi-slm");
	if (!existsSync(clone)) throw new Error("Run the agent step first.");
	const installDir = join(CACHE, "python");
	run("uv", ["python", "install", PYTHON_VERSION, "--install-dir", installDir]);
	const distribution = readdirSync(installDir).find(
		(entry) => entry.startsWith(`cpython-${PYTHON_VERSION}`) && existsSync(join(installDir, entry, "bin", "python3")),
	);
	if (!distribution) throw new Error(`No CPython ${PYTHON_VERSION} found in ${installDir}`);

	const target = join(RUNTIME, "python");
	rmSync(target, { recursive: true, force: true });
	// uv exposes the install through a version-less symlink; copy the real directory.
	cpSync(realpathSync(join(installDir, distribution)), target, { recursive: true, verbatimSymlinks: true });
	const python = join(target, "bin", "python3");

	const requirements = new Set();
	for (const extension of ["web-search", "enhanced-read"]) {
		const file = join(clone, ".pi", "extensions", extension, "requirements.txt");
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (line.trim() && !line.trim().startsWith("#")) requirements.add(line.trim());
		}
	}
	const requirementsFile = join(CACHE, "requirements.txt");
	writeFileSync(requirementsFile, `${[...requirements].join("\n")}\n`);
	run("uv", ["pip", "install", "--python", python, "--break-system-packages", "--link-mode", "copy", "-r", requirementsFile]);

	// Console scripts carry an absolute shebang, so they break once the app is
	// installed elsewhere. Drop them and add a markitdown launcher that survives the move.
	for (const entry of readdirSync(join(target, "bin"))) {
		if (!entry.startsWith("python")) rmSync(join(target, "bin", entry));
	}
	const markitdown = join(target, "bin", "markitdown");
	writeFileSync(markitdown, '#!/bin/sh\nexec "$(dirname "$0")/python3" -m markitdown "$@"\n');
	chmodSync(markitdown, 0o755);

	// Not needed at runtime.
	const libDir = join(target, "lib", `python${PYTHON_VERSION}`);
	for (const unused of ["test", "idlelib", "tkinter", "turtledemo", "ensurepip"]) {
		rmSync(join(libDir, unused), { recursive: true, force: true });
	}
	for (const entry of readdirSync(target, { withFileTypes: true, recursive: true })) {
		if (entry.isDirectory() && entry.name === "__pycache__") {
			rmSync(join(entry.parentPath, entry.name), { recursive: true, force: true });
		}
	}
	run(python, ["-c", "import ddgs, markitdown; print('python runtime ok')"]);
	run(markitdown, ["--version"]);
}

/**
 * Builds the OCR helper and installs it as `tesseract`, the command pi-slm's
 * read tool runs for images. It targets macOS 13 so it also runs on systems
 * older than the build machine.
 */
function bundleOcr(target) {
	const output = join(target, "tesseract");
	run("swiftc", ["-O", "-target", "arm64-apple-macos13.0", join(ROOT, "native", "ocr.swift"), "-o", output]);
	run(output, ["--version"]);
}

async function bundleTools() {
	const target = freshDir(join(RUNTIME, "bin"));
	bundleOcr(target);
	for (const tool of TOOLS) {
		const archive = await fetchPinned(tool.url, tool.sha256);
		const extracted = freshDir(join(CACHE, `${tool.name}-extract`));
		run("tar", ["-xzf", archive, "-C", extracted]);
		cpSync(findFile(extracted, tool.name), join(target, tool.name));
		chmodSync(join(target, tool.name), 0o755);
		run(join(target, tool.name), ["--version"]);
	}
}

mkdirSync(RUNTIME, { recursive: true });
if (wants("agent")) bundleAgent();
else if (wants("extensions")) bundleExtensions();
if (wants("llama")) await bundleLlama();
if (wants("python")) bundlePython();
if (wants("bin")) await bundleTools();

console.log(`\nRuntime ready: ${RUNTIME}`);
run("du", ["-sh", ...readdirSync(RUNTIME).map((entry) => join(RUNTIME, entry))]);
