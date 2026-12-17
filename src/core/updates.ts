import type { AppUpdater } from "electron-updater";
import type { UpdateState } from "../shared/types.ts";

type Driver = Pick<AppUpdater, "autoDownload" | "autoInstallOnAppQuit" | "checkForUpdates" | "downloadUpdate" | "quitAndInstall" | "on">;

/** The updater is constructed only for signed, packaged releases. All connections are opt-in. */
export class Updates {
	state: UpdateState;
	private readonly driver?: Driver;
	private readonly notify: (state: UpdateState) => void;
	private automatic = false;

	constructor(version: string, notify: (state: UpdateState) => void, driver?: Driver) {
		this.driver = driver;
		this.notify = notify;
		this.state = { version, phase: driver ? "idle" : "unavailable" };
		if (!driver) return;
		driver.autoDownload = false;
		driver.autoInstallOnAppQuit = false;
		driver.on("error", () => this.change("error"));
		driver.on("download-progress", (progress) => {
			if (this.state.phase === "downloading") this.change("downloading", this.state.next, Math.round(progress.percent));
		});
		driver.on("update-downloaded", ({ version }) => this.change("ready", version));
	}

	private change(phase: UpdateState["phase"], next?: string, percent?: number) {
		this.state = { version: this.state.version, phase, next, percent };
		this.notify(this.state);
	}

	enable(automatic: boolean) {
		this.automatic = automatic;
		if (automatic) return this.state.phase === "available" ? this.download() : this.check();
	}

	async check() {
		if (!this.driver || ["checking", "downloading", "ready"].includes(this.state.phase)) return;
		this.change("checking");
		try {
			const result = await this.driver.checkForUpdates();
			if (!result) this.change("error");
			else if (!result.isUpdateAvailable) this.change("current");
			else {
				this.change("available", result.updateInfo.version);
				if (this.automatic) await this.download();
			}
		} catch {
			this.change("error");
		}
	}

	async download() {
		if (!this.driver || this.state.phase !== "available") return;
		this.change("downloading", this.state.next, 0);
		try {
			await this.driver.downloadUpdate();
			// Only update-downloaded confirms that the package passed its checks.
		} catch {
			this.change("error");
		}
	}

	install() {
		if (!this.driver || this.state.phase !== "ready") return;
		this.driver.quitAndInstall(false, true);
	}
}
