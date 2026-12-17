#!/usr/bin/env node
/** Bundles the main process, preload script, renderer, smoke tests and benchmark into dist/, and compiles the Tailwind stylesheet. */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, "renderer"), { recursive: true });

const shared = {
	bundle: true,
	sourcemap: true,
	logLevel: "info",
	loader: { ".md": "text" },
	absWorkingDir: ROOT,
};
const node = { ...shared, platform: "node", target: "node22", format: "cjs", external: ["electron", "electron-updater"], define: { __INHOUSE_SIGNED_UPDATES__: JSON.stringify(process.env.INHOUSE_SIGNED_BUILD === "1") } };

await Promise.all([
	build({ ...node, entryPoints: ["src/main/main.ts"], outfile: "dist/main.js" }),
	build({ ...node, entryPoints: ["src/preload/preload.ts"], outfile: "dist/preload.js" }),
	// Loaded by main.js only for `npm run smoke:ui`; electron-builder leaves it out of the app.
	build({ ...node, entryPoints: ["src/main/smoke-ui.ts"], outfile: "dist/smoke-ui.js" }),
	build({ ...node, entryPoints: ["src/core/smoke.ts"], outfile: "dist/smoke.js" }),
	build({ ...node, entryPoints: ["src/core/bench.ts"], outfile: "dist/bench.js" }),
	build({
		...shared,
		platform: "browser",
		target: "chrome130",
		format: "iife",
		entryPoints: ["src/renderer/app.tsx"],
		outfile: "dist/renderer/app.js",
		jsx: "automatic",
		minify: true,
		define: { "process.env.NODE_ENV": '"production"' },
	}),
]);

cpSync(join(ROOT, "src", "renderer", "index.html"), join(DIST, "renderer", "index.html"));
// Tailwind scans src/renderer for class names and writes only the CSS that is used.
const isWin = process.platform === "win32";
const tailwind = spawnSync(
	join(ROOT, "node_modules", ".bin", isWin ? "tailwindcss.cmd" : "tailwindcss"),
	["-i", join("src", "renderer", "styles.css"), "-o", join("dist", "renderer", "styles.css"), "--minify"],
	{ cwd: ROOT, shell: isWin, stdio: ["ignore", "inherit", "inherit"] },
);
if (tailwind.status !== 0) process.exit(tailwind.status ?? 1);
