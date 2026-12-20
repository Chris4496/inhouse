/** Shared Tailwind class sets, so buttons and cards look the same everywhere. */

export function cn(...classes: Array<string | false | undefined>): string {
	return classes.filter(Boolean).join(" ");
}

const disabled = "disabled:opacity-40";

/** Standard bordered button. */
export const button = `rounded-lg border border-line bg-surface px-3 py-1.5 text-fg hover:bg-hover ${disabled} disabled:hover:bg-surface`;

/** The main action in a view. */
export const primaryButton = `rounded-lg border border-strong bg-strong px-3 py-1.5 font-semibold text-strong-fg hover:opacity-85 ${disabled} disabled:hover:opacity-40`;

/** Destructive action, such as deleting a chat. */
export const dangerButton = `rounded-lg border border-danger bg-danger px-3 py-1.5 font-semibold text-strong-fg hover:opacity-85 ${disabled} disabled:hover:opacity-40`;

/** Quiet button: no box until hovered. */
export const ghostButton = `rounded-lg px-2 py-1 text-muted hover:bg-hover hover:text-fg ${disabled} disabled:hover:bg-transparent disabled:hover:text-muted`;

/** Square icon-only button. */
export const iconButton = `${ghostButton} grid size-[30px] place-items-center !p-0`;

export const messageAction = `grid size-[28px] place-items-center rounded-lg text-muted hover:bg-hover hover:text-fg ${disabled} disabled:hover:bg-transparent`;

/** Text-only action, such as "Open". */
export const linkButton = "px-1 font-semibold text-accent hover:underline";

/** The raised box used for the message box and for questions. */
export const card = "rounded-2xl border border-line bg-surface shadow-card";

export const shortcut = "shrink-0 rounded border border-line/80 bg-bg/60 px-1.5 py-0.5 font-sans text-[0.74rem] font-medium leading-tight tracking-wide text-muted";

export const segments = "grid gap-1 rounded-lg bg-hover/65 p-0.5 dark:bg-black/15";

export function segment(selected: boolean) {
	return cn("inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-[0.82rem] font-medium",
		selected ? "bg-surface text-fg shadow-sm ring-1 ring-line/60 dark:bg-hover dark:ring-white/10" : "text-muted hover:text-fg");
}

/** Small rounded label for an attached file. */
export const chip = "inline-flex min-w-0 max-w-[min(260px,100%)] items-center gap-1 rounded-full border border-line bg-sunken px-2.5 py-px text-[0.85rem]";
