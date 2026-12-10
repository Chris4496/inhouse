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

/** Text-only action, such as "Open". */
export const linkButton = "px-1 font-semibold text-accent hover:underline";

/** The raised box used for the message box and for questions. */
export const card = "rounded-2xl border border-line bg-surface shadow-card";

/** Small rounded label for an attached file. */
export const chip = "inline-flex max-w-[260px] items-center gap-1 rounded-full border border-line bg-sunken px-2.5 py-px text-[0.85rem]";
