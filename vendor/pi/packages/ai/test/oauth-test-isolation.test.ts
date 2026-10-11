import * as fs from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveApiKey } from "./oauth.ts";

vi.mock("fs", async (importOriginal) => ({
	...(await importOriginal<typeof fs>()),
	existsSync: vi.fn(() => false),
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("offline test credential isolation", () => {
	it("does not access saved auth when offline test mode is enabled", async () => {
		vi.stubEnv("PI_TEST_NO_AUTH", "1");
		const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
		expect(await resolveApiKey("openai-codex")).toBeUndefined();
		expect(exists).not.toHaveBeenCalled();
	});
	it("still checks for saved auth outside offline test mode", async () => {
		vi.stubEnv("PI_TEST_NO_AUTH", "");
		const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
		expect(await resolveApiKey("openai-codex")).toBeUndefined();
		expect(exists).toHaveBeenCalledOnce();
	});
});
