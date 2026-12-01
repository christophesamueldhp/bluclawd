import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readinessMs } from "./helpers/heartbeats.ts";
import { conversation, FAUX, hasTmux, type RealPi, startRealPi } from "./helpers/real-pi.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const writeUnderAFile = { tool: "write", args: { path: "notes.txt/inner.txt", content: "unreachable" } };

describe.skipIf(!hasTmux)("a real-pi test's view of its pis", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it("fails at once, with the tool's own error, when a scripted write fails unexpectedly", async () => {
		const real = await startRealPi();
		pi = real;
		writeFileSync(join(real.cwd, "notes.txt"), "a file, not a directory\n");
		real.script("main", [writeUnderAFile, { text: "written" }, { text: "never asked" }]);
		real.start(["--", "Write the file."]);
		const started = Date.now();

		await expect(real.waitForRequests("main", 3)).rejects.toThrow(
			/main's write failed, which its script did not expect \(step 1\): EEXIST: file already exists, mkdir '.*notes\.txt'/,
		);
		expect(Date.now() - started).toBeLessThan(readinessMs);
	});

	it("goes on past a tool error its script expects", async () => {
		const real = await startRealPi();
		pi = real;
		writeFileSync(join(real.cwd, "notes.txt"), "a file, not a directory\n");
		real.script("main", [{ ...writeUnderAFile, expectError: true }, { text: "it failed, as planned" }]);
		real.start(["--", "Write the file."]);

		const main = await real.waitForRequests("main", 2);
		expect(conversation(main[1]).at(-1)).toMatchObject({ role: "toolResult", toolName: "write", isError: true });
	});

	it("lists every unexpected tool error, and fails nothing, with BLUCLAWD_LIST_TOOL_ERRORS set to a file", async () => {
		const real = await startRealPi();
		pi = real;
		const listed = join(real.cwd, "..", "tool-errors.txt");
		vi.stubEnv("BLUCLAWD_LIST_TOOL_ERRORS", listed);
		writeFileSync(join(real.cwd, "notes.txt"), "a file, not a directory\n");
		real.script("main", [writeUnderAFile, { tool: "nosuch", args: {} }, { text: "carried on" }]);
		real.start(["--", "Write the file."]);

		await real.waitForRequests("main", 3);
		expect(readFileSync(listed, "utf8").trim().split("\n")).toEqual([
			expect.stringMatching(
				/^test\/real-pi-diagnostics\.test\.ts > .* > lists every unexpected tool error.*: main's write failed, which its script did not expect \(step 1\): EEXIST/,
			),
			expect.stringMatching(
				/: main's nosuch failed, which its script did not expect \(step 2\): Tool nosuch not found$/,
			),
		]);
	});

	it("says where each run stopped when a wait times out", { timeout: piStartsTimeout(3) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi();
		pi = real;
		const never = join(real.cwd, "never");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Wait.", background: true } },
			{ text: "waiting" },
		]);
		real.script("look", [{ text: "Done.", until: never }]);
		real.start(["--", "Delegate the wait."]);
		await real.waitForRequests("look", 1);

		const timedOut = await waitFor(() => false).catch((error: Error) => error.message);
		expect(timedOut).toMatch(/^condition still false after \d+ms\n/);
		expect(timedOut).toMatch(/^run look \(sub_[\w-]+\): running, host \d+ hosted, child \d+ alive$/m);
		for (const phase of ["host.start", "host.spawned", "child.load", "child.configured"])
			expect(timedOut).toContain(`"phase":"${phase}"`);
	});
});
