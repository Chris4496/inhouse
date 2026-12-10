import type { AppPlatform } from "../shared/types.ts";

export interface PlatformCopy {
	device: string;
	yourDevice: string;
	fileManager: string;
	trash: string;
}

export function platformCopy(platform: AppPlatform): PlatformCopy {
	if (platform === "mac") {
		return { device: "this Mac", yourDevice: "your Mac", fileManager: "Finder", trash: "Trash" };
	}
	if (platform === "windows") {
		return { device: "this computer", yourDevice: "your computer", fileManager: "File Explorer", trash: "Recycle Bin" };
	}
	return { device: "this computer", yourDevice: "your computer", fileManager: "your file manager", trash: "Trash" };
}
