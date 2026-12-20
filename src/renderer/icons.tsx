import type { ReactNode } from "react";
import { cn } from "./ui.ts";

export function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			{children}
		</svg>
	);
}

export const FolderIcon = () => (
	<Icon>
		<path d="M1.8 4.2c0-.6.5-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.3c0 .6-.4 1-1 1H2.8c-.5 0-1-.4-1-1z" />
	</Icon>
);

export const GlobeIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="6.2" />
		<path d="M1.8 8h12.4M8 1.8c1.7 1.7 2.5 3.8 2.5 6.2s-.8 4.5-2.5 6.2c-1.7-1.7-2.5-3.8-2.5-6.2s.8-4.5 2.5-6.2z" />
	</Icon>
);
export function DisclosureIcon({ open }: { open?: boolean }) {
	return (
		<span aria-hidden="true" className={cn("inline-flex shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")}>
			<Icon size={13}><path d="m6 3.5 4.5 4.5L6 12.5" /></Icon>
		</span>
	);
}

export const CopyIcon = () => (
	<Icon>
		<rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
		<path d="M10.5 5.5V4.3a1.8 1.8 0 0 0-1.8-1.8H4.3a1.8 1.8 0 0 0-1.8 1.8v4.4a1.8 1.8 0 0 0 1.8 1.8h1.2" />
	</Icon>
);
export const CloseIcon = () => <Icon><path d="m4 4 8 8m0-8-8 8" /></Icon>;
export const CalendarIcon = () => (
	<Icon>
		<rect x="2" y="3.3" width="12" height="10.8" rx="2" />
		<path d="M5 1.8v3M11 1.8v3M2 7h12M5.2 10h.1m2.7 0h.1" />
	</Icon>
);
export const LockIcon = () => (
	<Icon>
		<rect x="2.8" y="6.8" width="10.4" height="7.5" rx="2" />
		<path d="M5 6.6V4.7a3 3 0 0 1 6 0v1.9m-3 3.2v1.6" />
	</Icon>
);
export const EditIcon = () => (
	<Icon><path d="m10.5 3 1-1a1.5 1.5 0 0 1 2 2.2l-8.9 9-3 .8.8-3zM9.7 4l2.2 2.2" /></Icon>
);
export const FileTextIcon = () => (
	<Icon><path d="M9.5 1.6H4A1.5 1.5 0 0 0 2.5 3v10A1.5 1.5 0 0 0 4 14.5h8a1.5 1.5 0 0 0 1.5-1.5V5.6zM9.5 1.6V5a.6.6 0 0 0 .6.6h3.4M5.5 8.4h5M5.5 11.2h3" /></Icon>
);
export const MailIcon = () => (
	<Icon><rect x="1.5" y="3" width="13" height="10" rx="2" /><path d="M2 4.5 8 9l6-4.5" /></Icon>
);
export const CompassIcon = () => (
	<Icon><circle cx="8" cy="8" r="6.45" /><path d="m11.2 4.8-2 4.4-4.4 2 2-4.4z" /></Icon>
);
export const CalculatorIcon = () => (
	<Icon><rect x="2.5" y="1.5" width="11" height="13" rx="1.7" /><path d="M5.5 4.8h5M5.5 8h.1M8 8h.1m2.4 0h.1M5.5 11h.1M8 11h.1m2.4 0h.1" /></Icon>
);
export const LatestIcon = () => <Icon><path d="m3.5 3.5 4.5 4 4.5-4m-9 5 4.5 4 4.5-4" /></Icon>;
export const DownloadIcon = () => <Icon><path d="M8 2v8m-3-3 3 3 3-3M2 10v2.5A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V10" /></Icon>;
export const ModelIcon = () => (
	<Icon>
		<path d="m8 1.4 6.4 3.3L8 8 1.6 4.7zM1.6 8 8 11.3 14.4 8M1.6 11.3 8 14.6l6.4-3.3" />
	</Icon>
);
export const SearchIcon = ({ size = 16 }: { size?: number }) => (
	<Icon size={size}>
		<circle cx="7" cy="7" r="4.8" />
		<path d="m10.6 10.6 3.5 3.5" />
	</Icon>
);
export const RegenerateIcon = () => (
	<Icon>
		<path d="M13.5 6.4a5.65 5.65 0 1 0-.4 4.1M13.5 2.7v3.7H9.8" />
	</Icon>
);
export const OpenIcon = () => <Icon size={14}><path d="M6 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3M8 8l6-6m-5 0h5v5" /></Icon>;
export const CompareIcon = () => <Icon><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M8 2.5v11M4 6h1.5m-1.5 3h1.5m5-3H12m-1.5 5H12m-1.5-2.5H12" /></Icon>;
export const SwapIcon = () => <Icon><path d="M2 5h12l-3-3m3 9H2l3 3" /></Icon>;
export const AlertIcon = () => <Icon><circle cx="8" cy="8" r="6.25" /><path d="M8 4.7v3.7M8 11.2v.1" /></Icon>;
export const DoneIcon = () => <Icon size={14}><path d="m3 8 3.3 3.3L13 4.6" /></Icon>;
export const ActivityIcon = () => (
	<Icon>
		<path d="m1.5 4 1.2 1.2L5 2.8m-3.5 8.5 1.2 1.2L5 10.1m2.5-5.9h6.8m-6.8 7.1h6.8" />
	</Icon>
);

function fileStyle(extension: string) {
	switch (extension) {
		case "pdf": return "text-rose-700 dark:text-rose-300";
		case "xls": case "xlsx": case "csv": case "tsv": case "ods": return "text-emerald-700 dark:text-emerald-300";
		case "doc": case "docx": case "odt": return "text-blue-700 dark:text-blue-300";
		case "ppt": case "pptx": case "odp": return "text-orange-700 dark:text-orange-300";
		default: return "text-muted";
	}
}

/** The file type stays legible without relying on colour or the operating system's file associations. */
export function DocumentIcon({ name, small = false }: { name: string; small?: boolean }) {
	const extension = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
	return (
		<svg className={cn("shrink-0", fileStyle(extension))} aria-hidden="true" width={small ? 16 : 36} height={small ? 18 : 40}
			viewBox="0 0 36 40" fill="none" stroke="currentColor" strokeWidth={small ? 2.5 : 1.5} strokeLinecap="round" strokeLinejoin="round">
			<path d="M10 2h13l10 10v22a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4Z" fill="currentColor" fillOpacity="0.075" />
			<path d="M23 2v7a3 3 0 0 0 3 3h7" />
			{small || !extension || extension.length > 4 ? (
				<path d="M13 19h13m-13 7h9" />
			) : (
				<g stroke="none">
					<rect x="0.5" y="18.5" width="30" height="14" rx="3.5" fill="currentColor" />
					<text x="15.5" y="28.5" fontSize={extension.length > 3 ? 8.5 : 9} fontWeight="750" letterSpacing="-.15" textAnchor="middle" fill="var(--surface)">{extension.toUpperCase()}</text>
				</g>
			)}
		</svg>
	);
}
