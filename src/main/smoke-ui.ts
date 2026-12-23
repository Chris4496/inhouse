/**
 * Drives the real window for `npm run smoke:ui` and saves screenshots, so the
 * interface can be checked without clicking through it by hand.
 *
 *   INHOUSE_SMOKE=1      wait until ready, send one prompt through the message box
 *   INHOUSE_SMOKE=answer-now  verify the Answer now button in a running reply
 *   INHOUSE_SMOKE=setup  capture the first-run screen only (never starts a download)
 *   INHOUSE_SMOKE_OUT    directory for screenshots (default: ./build/smoke)
 *   INHOUSE_SMOKE_PROMPT the prompt to send
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { app, type BrowserWindow } from "electron";
import type { Supervisor } from "../core/supervisor.ts";

const OUT = resolve(process.env.INHOUSE_SMOKE_OUT ?? join("build", "smoke"));
const TIMEOUT_MS = 240_000;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitFor(description: string, condition: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + TIMEOUT_MS;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
		await sleep(250);
	}
}

async function capture(window: BrowserWindow, name: string): Promise<void> {
	await sleep(400);
	const image = await window.webContents.capturePage();
	writeFileSync(join(OUT, `${name}.png`), image.toPNG());
	console.log(`[smoke] saved ${join(OUT, `${name}.png`)}`);
}

export async function runUiSmoke(window: BrowserWindow, supervisor: Supervisor, copied: () => string): Promise<void> {
	mkdirSync(OUT, { recursive: true });
	const page = <T>(script: string): Promise<T> => window.webContents.executeJavaScript(script) as Promise<T>;
	let exitCode = 0;
	try {
		await waitFor("the window", () => !window.webContents.isLoading());
		if (process.env.INHOUSE_SMOKE === "setup") {
			await waitFor("the first-run screen", () => supervisor.status.phase === "needs-model");
			await capture(window, "setup");
			return;
		}

		await waitFor("the assistant", () => {
			if (supervisor.status.phase === "error") throw new Error(JSON.stringify(supervisor.status));
			return supervisor.status.phase === "ready";
		});
		await waitFor("the home screen", () => page<boolean>(`!!document.querySelector("[data-testid=message-input]:not(:disabled)")`));
		if (process.env.INHOUSE_SMOKE === "answer-now") {
			await page(`(() => {
				const box = document.querySelector("[data-testid=message-input]");
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "Reply with the word ORCHID only.");
				box.dispatchEvent(new Event("input", { bubbles: true }));
			})()`);
			await waitFor("Send", () => page<boolean>(`!!document.querySelector("[data-testid=send]:not(:disabled)")`));
			await page(`document.querySelector("[data-testid=send]").click()`);
			await waitFor("Answer now", () => page<boolean>(`!!document.querySelector("[data-testid=answer-now]")`));
			const above = await page<boolean>(`(() => {
				const button = document.querySelector("[data-testid=answer-now]");
				const input = document.querySelector("[data-testid=message-input]");
				if (!button || button.getBoundingClientRect().bottom > input.getBoundingClientRect().top) return false;
				button.click();
				return true;
			})()`);
			if (!above) throw new Error("Answer now must be above the input box");
			await waitFor("the forced answer", () => page<boolean>(`
				!!document.querySelector("[data-testid=send]") &&
				(document.querySelector("[data-testid=assistant-message] .markdown")?.textContent ?? "").includes("ORCHID")
			`));
			const userMessages = await page<number>(`document.querySelectorAll("[data-testid=user-message]").length`);
			if (userMessages !== 1) throw new Error("Answer now added an extra visible user message");
			console.log("[smoke] Answer now appeared above the input box and completed the reply");
			return;
		}
		await capture(window, "welcome");

		// The settings button opens a panel with the appearance switch, and closes it again.
		await page(`document.querySelector("[data-testid=settings-button]").click()`);
		await waitFor("the settings panel", () => page<boolean>(`!!document.querySelector("[data-testid=settings-panel] [data-testid=theme-switch]")`));
		await capture(window, "settings");
		await page(`document.querySelector("[data-testid=settings-button]").click()`);
		await waitFor("the settings panel to close", () => page<boolean>(`!document.querySelector("[data-testid=settings-panel]")`));

		// The help button opens the introduction for new users.
		await page(`document.querySelector("[data-testid=help-button]").click()`);
		await waitFor("the introduction", () => page<boolean>(`!!document.querySelector("[data-testid=help-panel]")`));
		await capture(window, "help");
		await page(`document.querySelector("[data-testid=help-close]").click()`);
		await waitFor("the introduction to close", () => page<boolean>(`!document.querySelector("[data-testid=help-panel]")`));

		// The attach and send buttons sit the same distance from the edges of the message box.
		const insets = await page<{ left: number; right: number }>(`(() => {
			const box = document.querySelector("[data-testid=message-input]").parentElement.getBoundingClientRect();
			const attach = document.querySelector("button[aria-label='Attach files']").getBoundingClientRect();
			const send = document.querySelector("[data-testid=send]").getBoundingClientRect();
			return { left: attach.left - box.left, right: box.right - send.right };
		})()`);
		if (Math.abs(insets.left - insets.right) > 0.5) throw new Error(`Attach and send buttons are not aligned: ${JSON.stringify(insets)}`);
		console.log(`[smoke] attach and send buttons are inset equally (${insets.left}px)`);
		const hasWorkspace = supervisor.chats().foregroundCwd !== null;
		const starter = hasWorkspace
			? { title: "Find a file", prefix: "Find a file in the shared folder" }
			: { title: "Draft an email", prefix: "Draft a short, polite email" };
		await page(`[...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === ${JSON.stringify(starter.title)} || button.textContent === ${JSON.stringify(starter.title)}).click()`);
		await waitFor("the starter to prepare the draft", () =>
			page<boolean>(`document.querySelector("[data-testid=message-input]").value.startsWith(${JSON.stringify(starter.prefix)})`),
		);
		await page(`(() => {
			const box = document.querySelector("[data-testid=message-input]");
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "");
			box.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);

		const prompt =
			process.env.INHOUSE_SMOKE_PROMPT ??
			(hasWorkspace
				? "List the files in the shared folder, then tell me in one sentence what you can help with."
				: "Tell me in one sentence what you can help with.");
		await page(`(() => {
			const box = document.querySelector("[data-testid=message-input]");
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(prompt)});
			box.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		await waitFor("the Send button", () => page<boolean>(`!document.querySelector("[data-testid=send]")?.disabled`));
		await page(`document.querySelector("[data-testid=send]").click()`);
		let dialogs = 0;
		await waitFor("a reply", async () => {
			// Answer any question the assistant asks: confirm, or take the first option.
			if (await page<boolean>(`!!document.querySelector("[data-testid=dialog]")`)) {
				await capture(window, `dialog-${++dialogs}`);
				await page(`document.querySelector("[data-testid=dialog-primary], [data-testid=dialog-option]").click()`);
				return false;
			}
			return page<boolean>(`!!document.querySelector("[data-testid=assistant-message] .markdown") && !!document.querySelector("[data-testid=send]")`);
		});
		await capture(window, "chat");
		const text = await page<string>(`document.querySelector("[data-testid=thread]").innerText`);
		writeFileSync(join(OUT, "chat.txt"), text);
		console.log(`[smoke] conversation:\n${text}`);

		// Each user message and each reply's final text has a time and a copy button.
		const metas = await page<{ user: number; all: number; times: string[] }>(`(() => {
			const all = [...document.querySelectorAll("[data-testid=message-meta]")];
			return { user: document.querySelectorAll("[data-testid=user-message] [data-testid=message-meta]").length, all: all.length, times: all.map((meta) => meta.querySelector("time")?.innerText ?? "") };
		})()`);
		if (metas.user !== 1 || metas.all !== 2 || metas.times.some((time) => !/\d:\d\d/.test(time))) {
			throw new Error(`Expected a time and copy button under the prompt and the final reply only: ${JSON.stringify(metas)}`);
		}
		// The main process captures the API request without touching the user's clipboard.
		await page(`[...document.querySelectorAll("[data-testid=copy]")].at(-1).click()`);
		await waitFor("copying the reply", () => copied().trim().length > 20);
		console.log(`[smoke] time and copy shown under the prompt and the final reply (${metas.times.join(", ")}); copy works`);

		// Once the reply is written, the steps behind it fold into one line that opens on click.
		const steps = await page<{ count: number; folded: number; label: string }>(`(() => {
			const all = [...document.querySelectorAll("[data-testid=steps]")];
			return { count: all.length, folded: all.filter((group) => group.dataset.folded === "true").length, label: all[0]?.querySelector("[data-testid=steps-toggle]")?.innerText ?? "" };
		})()`);
		if (steps.count > 0) {
			if (steps.folded !== steps.count) throw new Error(`${steps.count - steps.folded} group(s) of steps stayed open after the reply.`);
			await page(`document.querySelector("[data-testid=steps-toggle]").click()`);
			await waitFor("the steps to open", () => page<boolean>(`document.querySelector("[data-testid=steps]").dataset.folded === "false"`));
			console.log(`[smoke] steps fold behind the reply ("${steps.label.trim()}") and open on click`);
		} else {
			console.log("[smoke] the reply had no steps before it");
		}

		// The model's reasoning shows as one collapsed line that opens on click.
		const thoughts = await page<{ count: number; height: number; label: string }>(`(() => {
			const all = [...document.querySelectorAll("[data-testid=thought]")];
			return { count: all.length, height: all[0]?.getBoundingClientRect().height ?? 0, label: all[0]?.innerText ?? "" };
		})()`);
		if (thoughts.count > 0) {
			if (thoughts.height > 30) throw new Error(`A collapsed thought takes ${thoughts.height}px.`);
			await page(`document.querySelector("[data-testid=thought] button").click()`);
			await waitFor("the reasoning text", () => page<boolean>(`(document.querySelector("[data-testid=thought-text]")?.innerText.length ?? 0) > 0`));
			await capture(window, "thought-open");
			await page(`document.querySelector("[data-testid=thought] button").click()`);
			console.log(`[smoke] reasoning shown collapsed (${thoughts.count} lines, ${thoughts.height}px each, "${thoughts.label.trim()}") and expands`);
		} else {
			console.log("[smoke] the model produced no reasoning in this reply");
		}

		// History: the chat is listed, a new chat clears the screen, and reopening restores it.
		await waitFor("the chat in the sidebar", () => page<boolean>(`!!document.querySelector('[data-testid=chat-item][data-active="true"]')`));
		await page(`document.querySelector('[data-testid=sidebar] button[aria-label="New chat"]').click()`);
		await waitFor("an empty new chat", () => page<boolean>(`!!document.querySelector("[data-testid=greeting]")`));
		await capture(window, "home");
		await page(`document.querySelector("[data-testid=chat-open]").click()`);
		await waitFor("the reopened chat", () => page<boolean>(`!!document.querySelector("[data-testid=assistant-message] .markdown")`));
		const reopened = await page<string>(`document.querySelector("[data-testid=thread]").innerText`);
		// A saved chat does not record how long the model thought, so compare without the timing.
		const untimed = (value: string) => value.replace(/Thought for \d+s/g, "Thought").trim();
		const brand = await page<boolean>(`!!document.querySelector("[data-testid=sidebar] [data-testid=logo]")`);
		if (!brand) throw new Error("The sidebar does not show the logo.");
		if (untimed(reopened) !== untimed(text)) throw new Error(`Reopened chat differs from the original:\n${reopened}`);
		console.log("[smoke] reopened chat matches the original");

		// Start a long reply, switch to another chat while it runs, then come back.
		const type = (value: string) =>
			page(`(() => {
				const box = document.querySelector("[data-testid=message-input]");
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(value)});
				box.dispatchEvent(new Event("input", { bubbles: true }));
			})()`);
		await page(`document.querySelector('[data-testid=sidebar] button[aria-label="New chat"]').click()`);
		await waitFor("an empty new chat", () => page<boolean>(`!!document.querySelector("[data-testid=greeting]")`));
		await type("Write a detailed 300-word guide to running an effective weekly team meeting.");
		await waitFor("the Send button", () => page<boolean>(`!document.querySelector("[data-testid=send]")?.disabled`));
		await page(`document.querySelector("[data-testid=send]").click()`);
		await waitFor("the running mark in the sidebar", () => page<boolean>(`!!document.querySelector('[data-testid=chat-item][data-running="true"] [data-testid=running]')`));
		await page(`document.querySelector('[data-testid=chat-item][data-running="false"] [data-testid=chat-open]').click()`);
		await waitFor("the other chat on screen", () =>
			page<boolean>(`document.querySelector('[data-testid=chat-item][data-active="true"]')?.dataset.running === "false" && !!document.querySelector("[data-testid=assistant-message] .markdown")`),
		);
		const stillRunning = await page<boolean>(`!!document.querySelector('[data-testid=chat-item][data-running="true"] [data-testid=running]')`);
		if (!stillRunning) throw new Error("The first chat stopped when another chat was opened.");
		// The message box catches up a render after the chat on screen changes.
		await waitFor("sending to be blocked while another chat is working", () =>
			page<boolean>(`document.querySelector("[data-testid=message-input]").placeholder.includes("still working")`),
		);
		await capture(window, "background-running");
		await waitFor("the background reply to finish", () => page<boolean>(`!document.querySelector('[data-testid=chat-item][data-running="true"]')`));
		await waitFor("the unread mark", () => page<boolean>(`!!document.querySelector("[data-testid=unread]")`));
		await capture(window, "background-done");
		await page(`document.querySelector("[data-testid=unread]").closest("button").click()`);
		await waitFor("the finished reply", () => page<boolean>(`[...document.querySelectorAll("[data-testid=assistant-message] .markdown")].reduce((total, part) => total + part.innerText.length, 0) > 400`));
		console.log("[smoke] background chat finished and reopened with its reply");

		// Text scrolled under the message box fades out instead of being cut off.
		await page(`document.querySelector("[data-testid=thread]").parentElement.scrollBy(0, -170)`);
		await sleep(1200);
		await capture(window, "fade");
		const fade = await page<{ height: number; image: string }>(`(() => {
			const element = document.querySelector("[data-testid=fade]");
			return { height: element.getBoundingClientRect().height, image: getComputedStyle(element).backgroundImage };
		})()`);
		if (fade.height < 10 || !fade.image.includes("gradient")) throw new Error(`No fade above the message box: ${JSON.stringify(fade)}`);

		// Hovering a chat shows its delete button without moving any row.
		const rows = () =>
			page<Array<{ top: number; height: number; x: number; y: number; deleteShown: boolean }>>(`[...document.querySelectorAll("[data-testid=chat-item]")].map((row) => {
				const box = row.getBoundingClientRect();
				return { top: box.top, height: box.height, x: box.left + box.width / 2, y: box.top + box.height / 2, deleteShown: row.querySelector("button[aria-label^=Delete]").offsetParent !== null };
			})`);
		const scrolledBy = await page<number>(`document.querySelector("[data-testid=sidebar] .overflow-y-auto").scrollTop`);
		if (scrolledBy !== 0) console.log(`[smoke] note: the chat list was scrolled by ${scrolledBy}px before the hover check`);
		await page(`document.querySelector("[data-testid=sidebar] .overflow-y-auto").scrollTo(0, 0)`);
		await sleep(150);
		const before = await rows();
		const target = before[0];
		if (!target || before.length < 2) throw new Error("Expected at least two chats in the sidebar.");
		window.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(target.x), y: Math.round(target.y) });
		await waitFor("the delete button on hover", async () => (await rows())[0]?.deleteShown === true);
		const hovered = await rows();
		const moved = hovered.some((row, index) => row.top !== before[index]?.top || row.height !== before[index]?.height);
		if (moved) throw new Error(`Rows moved on hover: ${JSON.stringify({ before, hovered })}`);
		const gap = (before[1]?.top ?? 0) - target.top - target.height;
		if (gap < 2) throw new Error(`Rows have no space between them (gap ${gap}px).`);
		await capture(window, "hover");
		// With enough chats to scroll: the scrollbar shows during a scroll and hides again after.
		const list = `document.querySelector("[data-testid=sidebar] .overflow-y-auto")`;
		if (await page<boolean>(`${list}.scrollHeight > ${list}.clientHeight`)) {
			window.webContents.sendInputEvent({ type: "mouseMove", x: 600, y: 300 });
			await capture(window, "scrollbar-idle");
			// The thumb's colour is the animated --scroll-thumb; read its opacity over time.
			const thumb = () =>
				page<number>(`(() => {
					const value = getComputedStyle(${list}).getPropertyValue("--scroll-thumb");
					const alpha = value.match(/[\\d.]+(?=\\)$)/);
					return value.includes("/") || value.startsWith("rgba") ? Number(alpha?.[0] ?? 0) : value === "transparent" ? 0 : 1;
				})()`);
			if ((await thumb()) !== 0) throw new Error("The scrollbar is visible while idle.");
			await page(`${list}.scrollBy(0, 120)`);
			await waitFor("the scrollbar during a scroll", async () => (await thumb()) > 0.4);
			await capture(window, "scrollbar-scrolling");
			const full = await thumb();
			await waitFor("the fade-out to start", () => page<boolean>(`${list}.dataset.scrolling === "off"`));
			const fading: number[] = [];
			for (let sample = 0; sample < 12 && (fading.at(-1) ?? 1) > 0; sample++) {
				await sleep(60);
				fading.push(Number((await thumb()).toFixed(2)));
			}
			const steps = fading.filter((value) => value > 0 && value < full).length;
			if (fading.at(-1) !== 0 || steps < 2) throw new Error(`The scrollbar did not fade out gradually: ${fading.join(", ")}`);
			await page(`${list}.scrollTo(0, 0)`);
			await waitFor("the list to settle", async () => (await thumb()) === 0);
			console.log(`[smoke] scrollbar fades out after scrolling (opacity ${full} → ${fading.join(" → ")})`);
		}
		window.webContents.sendInputEvent({ type: "mouseMove", x: 600, y: 300 });
		console.log(`[smoke] hover keeps rows in place (row height ${target.height}px, gap ${gap}px)`);

		// The sidebar slides shut and open again.
		const sidebarWidth = () => page<number>(`document.querySelector("[data-testid=sidebar-wrap]").getBoundingClientRect().width`);
		const open = await sidebarWidth();
		await page(`document.querySelector('button[aria-label="Hide sidebar"]').click()`);
		await sleep(80);
		const midway = await sidebarWidth();
		await waitFor("the sidebar to close", async () => (await sidebarWidth()) === 0 && (await page<boolean>(`!!document.querySelector('button[aria-label="Show sidebar"]')`)));
		await capture(window, "collapsed");
		await page(`document.querySelector('button[aria-label="Show sidebar"]').click()`);
		await waitFor("the sidebar to reopen", async () => (await sidebarWidth()) === open);
		if (!(midway > 0 && midway < open)) throw new Error(`The sidebar did not slide: ${open} → ${midway} → 0`);
		console.log(`[smoke] sidebar slides shut and open (${open}px → ${Math.round(midway)}px midway → 0)`);

		// Deleting a chat asks to confirm first; cancelling keeps it, confirming removes it.
		const chatCount = () => page<number>(`document.querySelectorAll("[data-testid=chat-item]").length`);
		const countBeforeDelete = await chatCount();
		await page(`document.querySelector('[data-testid=chat-item] button[aria-label^="Delete"]').click()`);
		await waitFor("the delete confirmation dialog", () => page<boolean>(`!!document.querySelector("[data-testid=delete-chat-dialog]")`));
		await capture(window, "delete-confirm");
		if ((await chatCount()) !== countBeforeDelete) throw new Error("Chat was deleted before confirming.");
		await page(`document.querySelector("[data-testid=delete-chat-cancel]").click()`);
		await waitFor("the delete confirmation dialog to close", () => page<boolean>(`!document.querySelector("[data-testid=delete-chat-dialog]")`));
		if ((await chatCount()) !== countBeforeDelete) throw new Error("Cancelling delete removed the chat.");
		await page(`document.querySelector('[data-testid=chat-item] button[aria-label^="Delete"]').click()`);
		await waitFor("the delete confirmation dialog again", () => page<boolean>(`!!document.querySelector("[data-testid=delete-chat-dialog]")`));
		await page(`document.querySelector("[data-testid=delete-chat-confirm]").click()`);
		await waitFor("the chat to be deleted", async () => (await chatCount()) === countBeforeDelete - 1);
		console.log("[smoke] deleting a chat confirms first, keeps it on cancel, and removes it on confirm");
	} catch (error) {
		exitCode = 1;
		console.error("[smoke] failed:", error);
		await capture(window, "failure").catch(() => {});
	} finally {
		await supervisor.shutdown();
		app.exit(exitCode);
	}
}
