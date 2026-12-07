#!/usr/bin/env node
/**
 * Assembles build/runtime: everything the app needs besides the model weights.
 *
 *   build/runtime/
 *     agent/    pi (built from vendor/pi) + extensions
 *     llama/    llama-server and its shared libs (pinned llama.cpp release)
 *     python/   standalone CPython with markitdown and ddgs installed
 *     bin/      fd and rg for pi's find/grep tools, and the OCR and Trash helpers
 *
 * Usage: node scripts/bundle-runtime.mjs [--only agent,llama,python,bin,extensions] [--force]
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(ROOT, ".cache");
const RUNTIME = join(ROOT, "build", "runtime");
/** The vendored pi source. */
const PI = join(ROOT, "vendor", "pi");

const PLATFORM = `${process.platform}-${process.arch}`;
const IS_WIN = process.platform === "win32";
if (PLATFORM !== "darwin-arm64" && PLATFORM !== "win32-x64") {
	throw new Error(`Only darwin-arm64 and win32-x64 are supported so far (this is ${PLATFORM}).`);
}

const LLAMA = {
	tag: "b12110",
	...(IS_WIN
		? {
				asset: "llama-b12110-bin-win-vulkan-x64.zip",
				sha256: "9732a5e48887ca54d0bfe4af4324dc85fd56cd8cda19b52df3542fa6ebe6874f",
			}
		: {
				asset: "llama-b12110-bin-macos-arm64.tar.gz",
				sha256: "4f5b8de12e0b9516658ca6a5764c6ffb3d7c659c3dd538556b1413c7b4050662",
			}),
};
const PYTHON_VERSION = "3.12";
const TOOLS = IS_WIN
	? [
			{
				name: "fd",
				binary: "fd.exe",
				url: "https://github.com/sharkdp/fd/releases/download/v10.5.0/fd-v10.5.0-x86_64-pc-windows-msvc.zip",
				sha256: "a227701b8551c35a9931d9f6da75503cf86d88e182d71fb849a70864c5d57cd7",
			},
			{
				name: "rg",
				binary: "rg.exe",
				url: "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-pc-windows-msvc.zip",
				sha256: "71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5",
			},
		]
	: [
			{
				name: "fd",
				binary: "fd",
				url: "https://github.com/sharkdp/fd/releases/download/v10.5.0/fd-v10.5.0-aarch64-apple-darwin.tar.gz",
				sha256: "b67e1836c468e42e411984b56e52fa7abec08c2bd22c867398e7cc134aac5e12",
			},
			{
				name: "rg",
				binary: "rg",
				url: "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-apple-darwin.tar.gz",
				sha256: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
			},
		];
/** The pi packages the app runs, in build order: each comes after the ones it depends on. */
const PI_PACKAGES = ["tui", "telemetry", "codemode", "mcp", "ai", "agent", "coding-agent"];
const PI_BUILD_SCRIPTS = {
	// `build` first regenerates the model catalogs from live provider APIs,
	// which no longer matches the source. Compile what is here.
	ai: "build:offline",
	// `build` also bundles the CLI into one file with a script from pi's
	// repository root. The app runs the unbundled dist/rpc-entry.js.
	"coding-agent": "build:unbundled",
};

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
		shell: IS_WIN && command === "npm",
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

function extractArchive(archive, destination) {
	const flags = archive.endsWith(".zip") ? ["-xf", archive, "-C", destination] : ["-xzf", archive, "-C", destination];
	run("tar", flags);
}

function findFile(directory, name) {
	for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
		if (entry.isFile() && entry.name === name) return join(entry.parentPath, entry.name);
	}
	throw new Error(`${name} not found under ${directory}`);
}

/** Newest modification time among pi's sources, to tell whether it needs rebuilding. */
function piSourceStamp() {
	let newest = statSync(join(PI, "package-lock.json")).mtimeMs;
	for (const pkg of PI_PACKAGES) {
		const directory = join(PI, "packages", pkg);
		newest = Math.max(newest, statSync(join(directory, "package.json")).mtimeMs);
		for (const entry of readdirSync(join(directory, "src"), { withFileTypes: true, recursive: true })) {
			if (entry.isFile()) newest = Math.max(newest, statSync(join(entry.parentPath, entry.name)).mtimeMs);
		}
	}
	return String(newest);
}

/**
 * pi-ai compiles its model catalogs in from src/providers/data, which pi's
 * repository does not hold: its release step generates them from live provider
 * APIs. vendor/pi-ai-model-data is that data from the published pi-ai package
 * of the same version.
 */
function placeModelData() {
	const target = join(PI, "packages", "ai", "src", "providers", "data");
	rmSync(target, { recursive: true, force: true });
	cpSync(join(ROOT, "vendor", "pi-ai-model-data"), target, { recursive: true, preserveTimestamps: true });
}

/** Installs pi's dependencies and compiles its packages, unless that is already done for this source. */
function buildPi() {
	placeModelData();
	const marker = join(CACHE, "pi-built");
	const stamp = piSourceStamp();
	if (!force && existsSync(marker) && readFileSync(marker, "utf8") === stamp) {
		console.log("pi is already built from the current source");
		return;
	}
	run("npm", ["ci", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: PI });
	for (const pkg of PI_PACKAGES) {
		run("npm", ["run", PI_BUILD_SCRIPTS[pkg] ?? "build"], { cwd: join(PI, "packages", pkg) });
	}
	mkdirSync(CACHE, { recursive: true });
	writeFileSync(marker, stamp);
}

function bundleAgent() {
	buildPi();
	const agentDir = freshDir(join(RUNTIME, "agent"));
	const tarballDir = freshDir(join(CACHE, "tarballs"));

	const dependencies = {};
	for (const pkg of PI_PACKAGES) {
		const packed = JSON.parse(
			run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", tarballDir], {
				cwd: join(PI, "packages", pkg),
				capture: true,
			}),
		)[0];
		const relPath = relative(agentDir, join(tarballDir, packed.filename)).replaceAll("\\", "/");
		dependencies[packed.name] = `file:${relPath}`;
	}
	// What the app's extensions import besides pi; resolved from the agent's node_modules.
	const extensionsPackage = JSON.parse(readFileSync(join(ROOT, "agent", "extensions", "package.json"), "utf8"));
	// `overrides` pins the pi packages to the tarballs built here; without it
	// npm would pull the upstream releases named in the shrinkwrap.
	writeFileSync(
		join(agentDir, "package.json"),
		`${JSON.stringify(
			{
				private: true,
				type: "module",
				dependencies: { ...dependencies, ...extensionsPackage.dependencies },
				// undici is named by version, not as "$undici": npm 10 (Node 22, as in CI) cannot resolve that reference.
				overrides: { ...dependencies, undici: extensionsPackage.dependencies.undici, "minimatch@>=7 <11.0.1": "11.0.1" },
			},
			undefined,
			"\t",
		)}\n`,
	);
	run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: agentDir });
	// pi-tui ships prebuilt .node addons for Linux, Windows and both Mac architectures;
	// keep only the current platform so macOS code signing never chokes on foreign binaries.
	const piTuiNative = join(agentDir, "node_modules", "@earendil-works", "pi-tui", "native");
	const foreignPrebuilds = IS_WIN
		? ["linux", "darwin", join("win32", "prebuilds", "win32-arm64")]
		: ["linux", "win32", join("darwin", "prebuilds", "darwin-x64")];
	for (const foreign of foreignPrebuilds) {
		rmSync(join(piTuiNative, foreign), { recursive: true, force: true });
	}
	bundleExtensions();
}

function bundleExtensions() {
	const target = freshDir(join(RUNTIME, "agent", "extensions"));
	const source = join(ROOT, "agent", "extensions");
	// Its package.json only lists dependencies, which bundleAgent installs.
	cpSync(source, target, { recursive: true, filter: (path) => path !== join(source, "package.json") });
}

async function bundleLlama() {
	const archive = await fetchPinned(
		`https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA.tag}/${LLAMA.asset}`,
		LLAMA.sha256,
	);
	const extracted = freshDir(join(CACHE, "llama-extract"));
	extractArchive(archive, extracted);
	const binaryName = IS_WIN ? "llama-server.exe" : "llama-server";
	const sourceDir = dirname(findFile(extracted, binaryName));
	const target = freshDir(join(RUNTIME, "llama"));
	for (const entry of readdirSync(sourceDir)) {
		const isSharedLib = IS_WIN ? entry.toLowerCase().endsWith(".dll") : entry.endsWith(".dylib");
		if (entry === binaryName || isSharedLib) {
			cpSync(join(sourceDir, entry), join(target, entry), { verbatimSymlinks: true });
		}
	}
	const license = readdirSync(sourceDir).find((entry) => entry.toUpperCase().startsWith("LICENSE"));
	if (license) cpSync(join(sourceDir, license), join(target, license), { recursive: true });
	writeFileSync(join(target, "VERSION"), `${LLAMA.tag}\n`);
	run(join(target, binaryName), ["--version"]);
}

function findPythonDistribution(installDir) {
	if (!existsSync(installDir)) return undefined;
	const entries = readdirSync(installDir);
	const hasPython = (entry) => existsSync(IS_WIN ? join(installDir, entry, "python.exe") : join(installDir, entry, "bin", "python3"));
	return (
		entries.find((entry) => entry.startsWith(`cpython-${PYTHON_VERSION}.`) && hasPython(entry)) ??
		entries.find((entry) => entry.startsWith(`cpython-${PYTHON_VERSION}`) && hasPython(entry))
	);
}

function bundlePython() {
	const installDir = join(CACHE, "python");
	let distribution = force ? undefined : findPythonDistribution(installDir);
	if (!distribution) {
		freshDir(installDir);
		run("uv", ["python", "install", PYTHON_VERSION, "--install-dir", installDir]);
		distribution = findPythonDistribution(installDir);
	}
	if (!distribution) throw new Error(`No CPython ${PYTHON_VERSION} found in ${installDir}`);

	const target = join(RUNTIME, "python");
	rmSync(target, { recursive: true, force: true });
	// uv exposes the install through a version-less symlink; copy the real directory.
	cpSync(realpathSync(join(installDir, distribution)), target, { recursive: true, verbatimSymlinks: true });
	const python = IS_WIN ? join(target, "python.exe") : join(target, "bin", "python3");

	// Every package is pinned with its hash (requirements.lock / requirements.win.lock,
	// made from requirements.txt), so nothing but the reviewed files ends up in the app.
	const lockFile = join(ROOT, IS_WIN ? "requirements.win.lock" : "requirements.lock");
	run("uv", ["pip", "install", "--python", python, "--break-system-packages", "--link-mode", "copy", "--require-hashes", "--no-deps", "-r", lockFile]);

	// Console scripts carry an absolute shebang/executable path, so they break once the
	// app is installed elsewhere. Drop them; on macOS add a relocatable markitdown
	// launcher, and on Windows the app runs `python.exe -B -m markitdown` directly.
	if (IS_WIN) {
		rmSync(join(target, "Scripts"), { recursive: true, force: true });
	} else {
		for (const entry of readdirSync(join(target, "bin"))) {
			if (!entry.startsWith("python")) rmSync(join(target, "bin", entry));
		}
		const markitdown = join(target, "bin", "markitdown");
		writeFileSync(markitdown, '#!/bin/sh\nexec "$(dirname "$0")/python3" -B -m markitdown "$@"\n');
		chmodSync(markitdown, 0o755);
	}

	// Not needed at runtime.
	const libDir = IS_WIN ? join(target, "Lib") : join(target, "lib", `python${PYTHON_VERSION}`);
	for (const unused of ["test", "idlelib", "tkinter", "turtledemo", "ensurepip"]) {
		rmSync(join(libDir, unused), { recursive: true, force: true });
	}
	for (const entry of readdirSync(target, { withFileTypes: true, recursive: true })) {
		if (entry.isDirectory() && entry.name === "__pycache__") {
			rmSync(join(entry.parentPath, entry.name), { recursive: true, force: true });
		}
	}
	const noBytecodeEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
	run(python, ["-B", "-c", "import ddgs, markitdown; print('python runtime ok')"], { env: noBytecodeEnv });
	if (IS_WIN) {
		run(python, ["-B", "-m", "markitdown", "--version"], { env: noBytecodeEnv });
	} else {
		run(join(target, "bin", "markitdown"), ["--version"], { env: noBytecodeEnv });
	}
}

/** Locates the .NET Framework 4.x C# compiler built into Windows. */
function findCsc() {
	const windir = process.env.WINDIR ?? "C:\\Windows";
	const csc = join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
	if (!existsSync(csc)) throw new Error(`C# compiler not found at ${csc}`);
	return csc;
}

/** Locates Windows.winmd from the installed Windows 10/11 SDK for WinRT OCR. */
function findWindowsWinmd() {
	const roots = [
		join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "UnionMetadata"),
		join(process.env.ProgramFiles ?? "C:\\Program Files", "Windows Kits", "10", "UnionMetadata"),
	];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		const versionDirs = readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && /^\d+\./.test(entry.name) && existsSync(join(root, entry.name, "Windows.winmd")))
			.map((entry) => entry.name)
			.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
		const newest = versionDirs.at(-1);
		if (newest) return join(root, newest, "Windows.winmd");
		const direct = join(root, "Windows.winmd");
		if (existsSync(direct)) return direct;
	}
	throw new Error("Windows.winmd not found in Windows Kits UnionMetadata. Install a Windows 10/11 SDK.");
}

/**
 * Builds the OCR helper and installs it as `tesseract`, the command pi's
 * read tool runs for images. On macOS it uses Apple Vision (targeting macOS 13);
 * on Windows it uses Windows 10/11's built-in Windows.Media.Ocr.OcrEngine.
 */
function bundleOcr(target) {
	if (IS_WIN) {
		const output = join(target, "tesseract.exe");
		const csc = findCsc();
		const winmd = findWindowsWinmd();
		const refs = [`/reference:${winmd}`];
		for (const dll of ["System.Runtime.dll", "System.Runtime.WindowsRuntime.dll"]) {
			const candidate = join(dirname(csc), dll);
			if (existsSync(candidate)) refs.push(`/reference:${candidate}`);
		}
		run(csc, ["/nologo", "/optimize", "/target:exe", ...refs, `/out:${output}`, join(ROOT, "native", "ocr.cs")]);
		run(output, ["--version"]);
		return;
	}
	const output = join(target, "tesseract");
	run("swiftc", ["-O", "-target", "arm64-apple-macos13.0", join(ROOT, "native", "ocr.swift"), "-o", output]);
	run(output, ["--version"]);
}

/** Builds the helper the delete tool uses to move items to the Trash / Recycle Bin. */
function bundleTrash(target) {
	if (IS_WIN) {
		const output = join(target, "trash.exe");
		const csc = findCsc();
		run(csc, [
			"/nologo",
			"/optimize",
			"/target:exe",
			"/reference:Microsoft.VisualBasic.dll",
			`/out:${output}`,
			join(ROOT, "native", "trash.cs"),
		]);
		run(output, ["--version"]);
		return;
	}
	const output = join(target, "trash");
	run("swiftc", ["-O", "-target", "arm64-apple-macos13.0", join(ROOT, "native", "trash.swift"), "-o", output]);
	run(output, ["--version"]);
}

async function bundleTools() {
	const target = freshDir(join(RUNTIME, "bin"));
	bundleOcr(target);
	bundleTrash(target);
	for (const tool of TOOLS) {
		const archive = await fetchPinned(tool.url, tool.sha256);
		const extracted = freshDir(join(CACHE, `${tool.name}-extract`));
		extractArchive(archive, extracted);
		const dest = join(target, tool.binary);
		cpSync(findFile(extracted, tool.binary), dest);
		if (!IS_WIN) chmodSync(dest, 0o755);
		run(dest, ["--version"]);
	}
}

function dirSizeBytes(directory) {
	let total = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile()) continue;
		const full = join(entry.parentPath, entry.name);
		const stat = lstatSync(full);
		if (!stat.isSymbolicLink()) total += stat.size;
	}
	return total;
}

mkdirSync(RUNTIME, { recursive: true });
if (wants("agent")) bundleAgent();
else if (wants("extensions")) bundleExtensions();
if (wants("llama")) await bundleLlama();
if (wants("python")) bundlePython();
if (wants("bin")) await bundleTools();

console.log(`\nRuntime ready: ${RUNTIME}`);
for (const entry of readdirSync(RUNTIME)) {
	const full = join(RUNTIME, entry);
	const mb = (dirSizeBytes(full) / (1024 * 1024)).toFixed(1);
	console.log(`  ${mb.padStart(6)} MB  ${entry}`);
}
