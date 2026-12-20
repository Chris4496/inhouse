import { type ReactNode, useLayoutEffect, useRef } from "react";
import { cn } from "./ui.ts";

/** Native modal focus, Escape handling, and a safe return to the control that opened it. */
export function Modal(props: {
	titleId: string;
	descriptionId?: string;
	testId?: string;
	alert?: boolean;
	className?: string;
	onDismiss(): void;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const element = dialog.current;
		if (!element) return;
		const previous = document.activeElement;
		element.showModal();
		return () => {
			element.close();
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
		};
	}, []);
	return (
		<dialog
			ref={dialog}
			role={props.alert ? "alertdialog" : undefined}
			aria-modal="true"
			aria-labelledby={props.titleId}
			aria-describedby={props.descriptionId}
			data-testid={props.testId}
			className={cn("no-drag m-auto max-h-[88vh] w-[calc(100%-3rem)] motion-safe:animate-[fade-in_0.15s_ease-out] overflow-auto rounded-2xl border border-line bg-surface p-6 text-fg shadow-card backdrop:bg-bg/80", props.className)}
			onCancel={(event) => { event.preventDefault(); props.onDismiss(); }}
			onPointerDown={(event) => {
				if (event.target !== event.currentTarget) return;
				const rect = event.currentTarget.getBoundingClientRect();
				if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) props.onDismiss();
			}}
		>
			{props.children}
		</dialog>
	);
}
