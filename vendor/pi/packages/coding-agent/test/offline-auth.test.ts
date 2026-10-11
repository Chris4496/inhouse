import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getRealAuthStorage, hasAuthForProvider, resolveApiKey } from "./utilities.ts";

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof fs>()),
	existsSync: vi.fn(() => false),
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

it("isolates saved credentials in offline test mode", async () => {
	vi.stubEnv("PI_TEST_NO_AUTH", "1");
	const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
	expect(await resolveApiKey("openai-codex")).toBeUndefined();
	expect(hasAuthForProvider("openai-codex")).toBe(false);
	expect(getRealAuthStorage().getAll()).toEqual({});
	expect(exists).not.toHaveBeenCalledWith(join(homedir(), ".pi", "agent", "auth.json"));
});
