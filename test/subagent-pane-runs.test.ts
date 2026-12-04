import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPaneSession } from "../daemon/run-queue.ts";
import { ORCHESTRATOR_ABSENT_AFTER_MS } from "../ext/subagents/rpc-host.ts";
import {
	conversation,
	DEFAULT_EXTENSIONS,
	FAUX,
	FAUX_ANTHROPIC,
	type FauxRequest,
	hasTmux,
	type RealPi,
	startRealPi,
	systemPrompt,
	toolNames,
} from "./helpers/real-pi.ts";
import { reportOf, runNamed, storedHost } from "./helpers/run-files.ts";
import { nothingWithin, piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const GATE = fileURLToPath(new URL("./fixtures/real-pi/approval-gate.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENV_PROBE = fileURLToPath(new URL("./fixtures/real-pi/env-probe.ts", import.meta.url));
const DRIFTED = fileURLToPath(new URL("./fixtures/real-pi/faux-drifted.ts", import.meta.url));
const PAST_RPC_APPROVAL_WAIT_MS = ORCHESTRATOR_ABSENT_AFTER_MS + 2_000;

function runRecord(agentDir: string, name: string): { runId: string; dir: string } {
	const { record, runDir } = runNamed(agentDir, name);
	return { runId: record.runId, dir: runDir };
}

function crash(real: RealPi, pane: string): void {
	const pid = Number(
		spawnSync("tmux", ["-S", real.tmux.socket, "display-message", "-p", "-t", `=${pane}:`, "#{pane_pid}"], {
			encoding: "utf8",
		}).stdout.trim(),
	);
	// Never 0, which would kill this whole process group.
	expect(pid).toBeGreaterThan(0);
	process.kill(pid, "SIGKILL");
}

const notes = (request: FauxRequest) =>
	conversation(request).flatMap(({ text }) => text.match(/The user instructed subagent .*/g) ?? []);

function gatedHost(real: RealPi, pane: string, runDir: string, gate: string): void {
	real.tmux.startRunHost(pane, runDir, [
		"/bin/sh",
		"-c",
		`while [ ! -e '${gate}' ]; do sleep 0.05; done; exec "$@"`,
		"sh",
		process.execPath,
		"--import",
		join(ROOT, "daemon/pi-resolve-hook.mjs"),
		join(ROOT, "ext/subagents/rpc-host.ts"),
		runDir,
	]);
}

async function startOrchestrator(extensions?: string[]): Promise<RealPi> {
	vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
	return startRealPi({ runsInPanes: true, ...(extensions ? { extensions } : {}) });
}

describe.skipIf(!hasTmux)("a run in a pane of its own", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it("finishes the tool turn that reaches its budget, then asks for one Report", async () => {
		const real = await startOrchestrator();
		pi = real;
		writeFileSync(join(real.cwd, "notes.txt"), "PELICAN\n");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Read notes.txt.", tokenBudget: 1 } },
			{ text: "Read the Report." },
		]);
		real.script("look", [{ tool: "read", args: { path: "notes.txt" } }, { text: "The codeword was PELICAN." }]);
		real.start(["--", "Delegate the look."]);
		const [, reply] = await real.waitForRequests("main", 2);
		const [first, last] = await real.waitForRequests("look", 2);
		expect(conversation(first).at(-1)?.text).toContain("Token budget: 1");
		expect(conversation(last).find(({ role }) => role === "toolResult")?.text).toContain("PELICAN");
		expect(conversation(last).at(-1)?.text).toContain("Write your Report now without calling tools.");
		expect(conversation(reply).at(-1)?.text).toContain("The codeword was PELICAN.");
		const { record, runDir } = runNamed(real.agentDir, "look");
		expect(record).toMatchObject({ status: "closed", budgetReached: true });
		expect(record.usage.cacheRead).toBeGreaterThan(0);
		expect(record.usage.cacheWrite).toBeGreaterThan(0);
		expect(reportOf(runDir, 1)?.text).toBe(
			`Budget reached: ${record.usage.totalTokens} of 1 tokens\nThe codeword was PELICAN.`,
		);
	});

	it("ends with no Report when the final turn only tries to call a tool", async () => {
		const real = await startOrchestrator();
		pi = real;
		writeFileSync(join(real.cwd, "notes.txt"), "PELICAN\n");
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: "explorer", name: "look", task: "Look.", tokenBudget: 1 },
				expectError: true,
			},
			{ text: "No Report." },
		]);
		real.script("look", [
			{ text: "Still looking." },
			{ tool: "read", args: { path: "notes.txt" }, expectError: true },
			{ text: "This third response should never be requested." },
		]);
		real.start(["--", "Delegate the look."]);
		const [, reply] = await real.waitForRequests("main", 2);
		expect(conversation(reply).at(-1)?.text).toContain("no Report was stored");
		const { record, runDir } = runNamed(real.agentDir, "look");
		expect(record).toMatchObject({
			status: "failed",
			errorMessage: "Its work ended, but no Report was stored.",
		});
		expect(record.budgetReached).toBeUndefined();
		expect(reportOf(runDir, 1)).toBeUndefined();
		expect(readFileSync(record.transcriptPath ?? "", "utf8")).toContain("The final Report turn cannot call tools.");
		expect(real.requests("look")).toHaveLength(2);
	});

	it("reports a crash when its pi is killed during the budget's final Report turn", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: "explorer", name: "look", task: "Look.", tokenBudget: 1 },
				expectError: true,
			},
			{ text: "Saw the crash." },
		]);
		real.script("look", [{ text: "Still looking." }, { text: "Never.", until: join(real.cwd, "never") }]);
		real.start(["--", "Delegate the look."]);
		const [, final] = await real.waitForRequests("look", 2);
		expect(conversation(final).at(-1)?.text).toContain("Write your Report now without calling tools.");
		const { runDir } = runNamed(real.agentDir, "look");
		const child = Number(storedHost(runDir).childPid);
		expect(child).toBeGreaterThan(0);
		process.kill(child, "SIGKILL");

		const [, reply] = await real.waitForRequests("main", 2);
		expect(conversation(reply).at(-1)?.text).toContain(
			"Outcome: failed: its pi exited before its work settled (SIGKILL).",
		);
		expect(runNamed(real.agentDir, "look").record.budgetReached).toBeUndefined();
	});

	it(
		"applies the smaller role or call budget independently in a Batch and Chain",
		{ timeout: piStartsTimeout(5) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const agents = join(real.agentDir, "agents");
			mkdirSync(agents);
			writeFileSync(
				join(agents, "scout.md"),
				"---\nname: scout\ndescription: Scout.\ntools: [read]\ntokenBudget: 2\n---\nLook around.",
			);
			const scout = (name: string, tokenBudget?: number) => ({
				agent: "scout",
				name,
				task: "Look.",
				...(tokenBudget === undefined ? {} : { tokenBudget }),
			});
			const roomy = { ...scout("roomy", 1_000_000), agent: "explorer" };
			real.script("main", [
				{ tool: "subagent", args: { tasks: [scout("lower", 1), scout("higher", 100_000), roomy] } },
				{
					tool: "subagent",
					args: {
						chain: [scout("role"), scout("step", 1), { resume: "role", task: "Check again.", tokenBudget: 1 }],
					},
				},
				{ text: "Read all Reports." },
			]);
			for (const name of ["lower", "higher", "role", "step"]) {
				real.script(name, [
					{ text: "Looked." },
					{ text: "Here is my Report." },
					{ text: "Checked." },
					{ text: "Second Report." },
				]);
			}
			real.script("roomy", [{ text: "A normal Report." }]);
			real.start(["--", "Delegate the work."]);
			await real.waitForRequests("main", 3);
			for (const [name, limit] of [
				["lower", 1],
				["higher", 2],
				["role", 2],
				["step", 1],
			] as const) {
				const { record, runDir } = runNamed(real.agentDir, name);
				expect(conversation(real.requests(name)[0]).at(-1)?.text).toContain(`Token budget: ${limit} token`);
				expect(reportOf(runDir, 1)?.text).toMatch(new RegExp(`^Budget reached: \\d+ of ${limit} tokens\\n`));
				expect(record).toMatchObject({ status: "closed", budgetReached: true });
			}
			const role = await real.waitForRequests("role", 4);
			expect(conversation(role[2]).at(-1)?.text).toContain("Token budget: 1 token for this generation");
			expect(reportOf(runNamed(real.agentDir, "role").runDir, 2)?.text).toMatch(
				/^Budget reached: \d+ of 1 tokens\nSecond Report\.$/,
			);
			const roomyRun = runNamed(real.agentDir, "roomy");
			expect(roomyRun.record.budgetReached).toBeUndefined();
			expect(reportOf(roomyRun.runDir, 1)?.text).toBe("A normal Report.");
			expect(real.requests("roomy")).toHaveLength(1);
		},
	);

	it("refuses invalid call budgets before launching any Run", async () => {
		const real = await startOrchestrator();
		pi = real;
		const explorer = { agent: "explorer", name: "look", task: "Look." };
		real.script("main", [
			{ tool: "subagent", args: { ...explorer, tokenBudget: "2" }, expectError: true },
			{
				tool: "subagent",
				args: { tasks: [explorer, { ...explorer, name: "also", tokenBudget: true }] },
				expectError: true,
			},
			{
				tool: "subagent",
				args: { chain: [explorer, { resume: "look", task: "Look again.", tokenBudget: null }] },
				expectError: true,
			},
			{ tool: "subagent", args: { ...explorer, tokenBudget: 1.5 }, expectError: true },
			{ text: "Read the refusals." },
		]);
		real.start(["--", "Try the calls."]);
		const [, ...replies] = await real.waitForRequests("main", 5);
		for (const reply of replies)
			expect(conversation(reply).at(-1)?.text).toContain('"tokenBudget": must be a positive integer');
		expect(real.requests("look")).toEqual([]);
		expect(real.requests("also")).toEqual([]);
	});

	it("counts the user's typed Resume as a new Generation", { timeout: piStartsTimeout(2) }, async () => {
		const real = await startOrchestrator([...DEFAULT_EXTENSIONS, "background-bash"]);
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "kept", task: "Remember PELICAN.", tokenBudget: 1 } },
			{ text: "kept remembered" },
			{ text: "Read the resumed Report." },
		]);
		real.script("kept", [
			{ text: "Remembered." },
			{ text: "My Report." },
			{ text: "Added HERON." },
			{ text: "My resumed Report." },
		]);
		const orchestrator = real.start(["--", "delegate"]);
		real.attach(orchestrator);
		await real.waitForRequests("main", 2);
		const { record: first, runDir } = runNamed(real.agentDir, "kept");
		await waitFor(() => expect(real.tmux.capture(orchestrator, 80).join("\n")).toContain("kept remembered"));
		real.tmux.sendKeys(orchestrator, ["/tasks", "Enter"]);
		await waitFor(() => expect(real.tmux.capture(orchestrator, 80).join("\n")).toMatch(/Done \(1\)/));
		real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
		const resumed = runPaneSession(first.runId, 1);
		await waitFor(() => expect(real.shown()).toBe(resumed));
		await waitFor(() => expect(real.tmux.capture(resumed, 80).join("\n")).toContain("← subagent of"));
		const resumedRun = () => runNamed(real.agentDir, "kept").record;
		expect(resumedRun().budgetReached).toBeUndefined();
		real.tmux.sendKeys(resumed, ["Also remember HERON.", "Enter"]);
		const kept = await real.waitForRequests("kept", 4);
		expect(conversation(kept[2]).at(-1)?.text).toMatch(
			/^Also remember HERON\.\n\nToken budget: 1 token for this generation/,
		);
		await waitFor(() => expect(resumedRun()).toMatchObject({ status: "closed", generation: 1, budgetReached: true }));
		const total = resumedRun().usage.totalTokens - first.usage.totalTokens;
		expect(total).toBeGreaterThan(1);
		expect(reportOf(runDir, 2)?.text).toBe(`Budget reached: ${total} of 1 tokens\nMy resumed Report.`);
	});

	it("excludes a Forked run's copied prefix from its budget count", { timeout: piStartsTimeout(2) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX_ANTHROPIC);
		const real = await startRealPi({ runsInPanes: true, fauxAnthropic: true });
		pi = real;
		real.script("main", [
			{ text: "Earlier work." },
			{ tool: "subagent", args: { name: "look", task: "Continue the look.", tokenBudget: 1, tools: ["read"] } },
			{ text: "Read the Report." },
		]);
		real.script("look", [{ text: "Looked." }, { text: "Here is the Report." }]);
		const orchestrator = real.start(["--", "Look around."]);
		await waitFor(() => expect(real.tmux.capture(orchestrator, 80).join("\n")).toContain("Earlier work."));
		real.tmux.sendKeys(orchestrator, ["Delegate the follow-up.", "Enter"]);
		await real.waitForRequests("main", 3);
		const [first] = await real.waitForRequests("look", 2);
		expect(conversation(first)).toContainEqual({ role: "assistant", text: "Earlier work." });
		const { record, runDir } = runNamed(real.agentDir, "look");
		expect(record.usage.output).toBe(7);
		expect(reportOf(runDir, 1)?.text).toBe(
			`Budget reached: ${record.usage.totalTokens} of 1 tokens\nHere is the Report.`,
		);
	});

	it.each([
		{ mode: "print", args: ["-p", "--", "Delegate the look."] },
		{ mode: "json", args: ["--mode", "json", "--", "Delegate the look."] },
		{ mode: "rpc", args: ["--mode", "rpc"] },
	])("launches an RPC run from a $mode session in agent view's tmux", async ({ mode, args }) => {
		const real = await startOrchestrator();
		pi = real;
		const gate = join(real.cwd, "look.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look." } },
			{ text: "done" },
		]);
		real.script("look", [{ text: "Looked.", until: gate }]);
		const pane = real.start(args);
		if (mode === "rpc") {
			real.tmux.sendKeys(pane, [JSON.stringify({ type: "prompt", message: "Delegate the look." }), "Enter"]);
		}
		await real.waitForRequests("look", 1);
		const { runId } = runRecord(real.agentDir, "look");
		expect(real.tmux.hasSession(runPaneSession(runId, 0))).toBe(false);
		writeFileSync(gate, "");
		await real.waitForRequests("main", 2);
	});

	it("ignores project subagents.panes and shows one warning naming global settings", async () => {
		const real = await startOrchestrator();
		pi = real;
		const projectSettings = join(real.cwd, ".pi");
		mkdirSync(projectSettings);
		writeFileSync(join(projectSettings, "settings.json"), JSON.stringify({ subagents: { panes: false } }));
		const gate = join(real.cwd, "second.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "first", task: "Look once." } },
			{ tool: "subagent", args: { agent: "explorer", name: "second", task: "Look again." } },
			{ text: "done" },
		]);
		real.script("first", [{ text: "Looked." }]);
		real.script("second", [{ text: "Looked again.", until: gate }]);
		const pane = real.start(["--approve"]);
		const warning = "Project subagents.panes is ignored.";
		await waitFor(() => {
			const screen = real.tmux.capture(pane, 200).join(" ").replace(/\s+/g, " ");
			expect(screen.match(/Project subagents\.panes is ignored\./g)).toHaveLength(1);
			expect(screen).toContain("global settings.json");
		});
		real.tmux.sendKeys(pane, ["Delegate twice.", "Enter"]);
		await real.waitForRequests("second", 1);
		const { runId } = runRecord(real.agentDir, "second");
		expect(real.tmux.hasSession(runPaneSession(runId, 0))).toBe(true);
		const warnings = real.tmux.capture(pane, 200).filter((line) => line.includes(warning));
		expect(warnings.length).toBeLessThanOrEqual(1);
		writeFileSync(gate, "");
		await real.waitForRequests("main", 3);
	});

	it("works in a pane the user can watch, as it would on RPC, and its pane closes once its Report is stored", async () => {
		const real = await startOrchestrator();
		pi = real;
		writeFileSync(join(real.cwd, "notes.txt"), "the codeword is PELICAN\n");
		const gate = join(real.cwd, "look.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Read notes.txt and say the codeword." } },
			{ text: "the look is done" },
		]);
		real.script("look", [
			{ tool: "read", args: { path: "notes.txt" } },
			{ text: "The codeword is PELICAN.", until: gate },
		]);
		real.start(["--", "Delegate the look."]);
		const look = await real.waitForRequests("look", 2);

		expect(systemPrompt(look[0])).toContain("You are `explorer`, an exploration subagent");
		expect(conversation(look[0])).toEqual([
			{ role: "user", text: expect.stringContaining("Read notes.txt and say the codeword.") },
		]);
		expect(toolNames(look[0]).sort()).toEqual(["codemode", "find", "grep", "ls", "read", "subagent_message"]);

		const { runId } = runRecord(real.agentDir, "look");
		const pane = runPaneSession(runId, 0);
		expect(real.tmux.hasSession(pane)).toBe(true);
		await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Read notes.txt"));
		expect((await real.rows()).map((row) => row.label)).not.toContain("look");

		writeFileSync(gate, "");
		const main = await real.waitForRequests("main", 2);
		const result = conversation(main[1]).at(-1);
		expect(result?.text).toContain("The codeword is PELICAN.");
		expect(result?.text).toContain("Outcome: completed");
		expect(result?.text).toContain("Process: exited with code 0");
		await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
		expect(runNamed(real.agentDir, "look").record).toMatchObject({
			backend: "rpc",
			status: "closed",
		});
	});

	it("asks the user for an approval in its own pane, its orchestrator's panel saying it needs input", async () => {
		const real = await startOrchestrator();
		pi = real;
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, GATE].join(":"));
		writeFileSync(join(real.cwd, "secret.gated"), "OSPREY\n");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Read secret.gated." } },
			{ text: "done" },
		]);
		real.script("look", [{ tool: "read", args: { path: "secret.gated" } }, { text: "It says OSPREY." }]);
		real.start(["--", "Delegate the look."]);
		await real.waitForRequests("look", 1);
		const { runId } = runRecord(real.agentDir, "look");
		const pane = runPaneSession(runId, 0);
		await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Allow this subagent read"));
		await waitFor(() => expect(runNamed(real.agentDir, "look").record.activity).toBe("awaiting_input"));

		real.tmux.sendKeys(pane, ["Enter"]);
		const look = await real.waitForRequests("look", 2);
		expect(conversation(look[1]).at(-1)?.text).toContain("OSPREY");
		const main = await real.waitForRequests("main", 2);
		expect(conversation(main[1]).at(-1)?.text).toContain("It says OSPREY.");
	});

	it(
		"keeps an approval waiting while its orchestrator is there, and blocks it once that orchestrator is gone",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, GATE].join(":"));
			writeFileSync(join(real.cwd, "secret.gated"), "OSPREY\n");
			real.script("main", [
				{
					tool: "subagent",
					args: { agent: "explorer", name: "look", task: "Read secret.gated.", background: true },
				},
				{ text: "waiting" },
			]);
			real.script("look", [
				{ tool: "read", args: { path: "secret.gated" }, expectError: true },
				{ text: "It was blocked." },
			]);
			const orchestrator = real.start(["--", "Delegate the look."]);
			await real.waitForRequests("look", 1);
			const { runId, dir } = runRecord(real.agentDir, "look");
			const pane = runPaneSession(runId, 0);
			await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Allow this subagent read"));

			await nothingWithin(PAST_RPC_APPROVAL_WAIT_MS);
			expect(real.requests("look")).toHaveLength(1);
			expect(real.tmux.capture(pane, 200).join("\n")).toContain("Allow this subagent read");

			real.attach(pane);
			await waitFor(() => expect(real.shown()).toBe(pane));
			crash(real, orchestrator);
			const other = real.start([]);
			await waitFor(() => expect(real.tmux.capture(other, 80).join("\n")).toContain("← for agents"));
			real.tmux.moveClients(pane, other);
			const look = await real.waitForRequests("look", 2);
			expect(conversation(look[1]).at(-1)?.text).toContain("Blocked: read");
			await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
			expect(reportOf(dir, 1)?.outcome).toEqual({
				status: "completed",
			});
		},
	);

	it(
		"follows its orchestrator to the pane its session is reopened in after a crash: its approval waits for it there",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, GATE].join(":"));
			writeFileSync(join(real.cwd, "secret.gated"), "OSPREY\n");
			const gate = join(real.cwd, "look.go");
			real.script("main", [
				{
					tool: "subagent",
					args: { agent: "explorer", name: "look", task: "Read secret.gated.", background: true },
				},
				{ text: "waiting" },
				{ text: "read the report" },
			]);
			real.script("look", [
				{ tool: "read", args: { path: "secret.gated" } },
				{ text: "It says OSPREY.", until: gate },
			]);
			const orchestrator = real.start(["--", "Delegate the look."]);
			await real.waitForRequests("main", 2);
			await real.waitForRequests("look", 1);
			const sessionFile = await waitFor(async () => {
				const file = (await real.rows()).find((row) => row.pane === orchestrator)?.sessionFile;
				expect(file).toBeDefined();
				return file ?? "";
			});
			const { runId } = runRecord(real.agentDir, "look");
			const pane = runPaneSession(runId, 0);
			const asking = () => real.tmux.capture(pane, 200).join("\n");
			await waitFor(() => expect(asking()).toContain("Allow this subagent read"));

			real.attach(pane);
			await waitFor(() => expect(real.shown()).toBe(pane));
			crash(real, orchestrator);
			const settingsPath = join(real.agentDir, "settings.json");
			const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
			writeFileSync(settingsPath, JSON.stringify({ ...settings, subagents: { panes: false } }));
			const reopened = real.start(["--session", sessionFile]);
			const panel = () => real.tmux.capture(reopened, 80).join("\n");
			await waitFor(() => expect(panel()).toMatch(/look\s.*needs input/));

			real.tmux.moveClients(pane, reopened);
			await waitFor(() => expect(real.shown()).toBe(reopened));
			await nothingWithin(PAST_RPC_APPROVAL_WAIT_MS);
			expect(real.requests("look")).toHaveLength(1);
			expect(asking()).toContain("Allow this subagent read");
			expect(panel()).toMatch(/look\s.*needs input/);

			real.tmux.moveClients(reopened, pane);
			await waitFor(() => expect(real.shown()).toBe(pane));
			real.tmux.sendKeys(pane, ["Enter"]);
			const look = await real.waitForRequests("look", 2);
			expect(conversation(look[1]).at(-1)?.text).toContain("OSPREY");
			real.tmux.sendKeys(pane, ["Left"]);
			await waitFor(() => expect(real.shown()).toBe(reopened));

			real.tmux.moveClients(reopened, pane);
			await waitFor(() => expect(real.shown()).toBe(pane));
			writeFileSync(gate, "");
			const main = await real.waitForRequests("main", 3);
			expect(conversation(main[2]).at(-1)?.text).toContain("It says OSPREY.");
			await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
			await waitFor(() => expect(real.shown()).toBe(reopened));
		},
	);

	it("stops when its orchestrator stops it: its pane closes, and its work so far is its Report", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "work", task: "Look.", background: true } },
			{ text: "waiting" },
			{ tool: "subagent_stop", args: { agent: "work" } },
			{ text: "stopped it" },
		]);
		real.script("work", [{ text: "Never.", until: join(real.cwd, "never") }]);
		const orchestrator = real.start(["--", "delegate"]);
		await real.waitForRequests("work", 1);
		await real.waitForRequests("main", 2);
		const { runId, dir } = runRecord(real.agentDir, "work");
		const pane = runPaneSession(runId, 0);
		expect(real.tmux.hasSession(pane)).toBe(true);

		real.tmux.sendKeys(orchestrator, ["stop work", "Enter"]);
		await real.waitForRequests("main", 4);
		await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
		expect(runNamed(real.agentDir, "work").record).toMatchObject({ status: "cancelled" });
		expect(reportOf(dir, 1)?.outcome).toMatchObject({
			status: "stopped",
		});
	});

	it("fails before it is given its task when its pi cannot use the admitted model, as on RPC (#426)", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", DRIFTED);
		const real = await startRealPi({ runsInPanes: true });
		pi = real;
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: "explorer", name: "invented", task: "Look.", model: "faux/faux-1", thinkingLevel: "off" },
			},
			{ text: "it failed" },
		]);
		real.start(["--", "delegate"]);
		const main = await real.waitForRequests("main", 2);

		expect(
			conversation(main[1])
				.filter(({ role }) => role === "toolResult")
				.at(-1)?.text,
		).toMatch(
			/Outcome: failed: its pi cannot use faux\/faux-1: the model is unknown to it, or it has no authentication for it\./,
		);
		expect(real.requests("invented")).toHaveLength(0);
	});

	it(
		"does not start when the daemon restarted before its host took the run's environment, and frees its slot",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, ENV_PROBE].join(":"));
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), subagents: { maxActive: 1 } }),
			);
			const [holdGo, lookGo, nextGo, nextDone, hostGo] = ["hold", "look", "next", "next.done", "host"].map((name) =>
				join(real.cwd, `${name}.go`),
			);
			const launch = (name: string) => ({
				tool: "subagent",
				args: { agent: "explorer", name, task: "Look.", background: true },
			});
			real.script("main", [
				launch("hold"),
				{ ...launch("look"), until: lookGo },
				{ ...launch("next"), until: nextGo },
				...Array(6).fill({ text: "waiting" }),
			]);
			real.script("hold", [{ text: "Held.", until: holdGo }]);
			real.script("look", [{ text: "Looked." }]);
			real.script("next", [{ text: "Next.", until: nextDone }]);
			const secret = `SECRET-${randomUUID()}`;
			vi.stubEnv("BC_TEST_SECRET", secret);
			real.start(["--", "delegate"]);
			spawnSync("tmux", ["-S", real.tmux.socket, "set-environment", "-g", "-u", "BC_TEST_SECRET"]);
			await real.waitForRequests("hold", 1);
			writeFileSync(lookGo, "");
			const record = (name: string) => runNamed(real.agentDir, name).record;
			await waitFor(() => expect(record("look").status).toBe("starting"));

			const { runId, dir } = runRecord(real.agentDir, "look");
			gatedHost(real, runPaneSession(runId, 0), dir, hostGo);
			writeFileSync(holdGo, "");
			await waitFor(() => expect(record("look").status).toBe("running"));
			writeFileSync(nextGo, "");
			await waitFor(() => expect(record("next").status).toBe("starting"));
			const shutdownAt = Date.now();
			const down = await real.client.shutdownDaemon();
			expect({ ...down, ms: Date.now() - shutdownAt }).toEqual({ ok: true, ms: expect.any(Number) });
			await waitFor(async () => expect(await real.client.isRunning()).toBe(true));
			writeFileSync(hostGo, "");

			await waitFor(() =>
				expect(record("look")).toMatchObject({
					status: "failed",
					errorMessage: expect.stringMatching(
						/^It did not start: the daemon restarted, or could not be reached, between launching the run.s host and that host taking/,
					),
				}),
			);
			await waitFor(() =>
				expect(JSON.stringify(real.requests("main").map(conversation))).toMatch(
					/Subagent \\"look\\" \(sub_[^)]+\) did not start: the daemon restarted/,
				),
			);
			expect(real.requests("look")).toEqual([]);
			await real.waitForRequests("next", 1);
			const next = runRecord(real.agentDir, "next");
			await waitFor(() => expect(readFileSync(join(next.dir, "env-probe"), "utf8")).toBe("set"));
			const base = dirname(real.agentDir);
			const found = spawnSync("grep", ["-rlF", "-D", "skip", secret, base], { encoding: "utf8" });
			expect({ status: found.status, stdout: found.stdout }).toEqual({ status: 1, stdout: "" });
			const started = spawnSync(
				"tmux",
				["-S", real.tmux.socket, "show-environment", "-t", `=${runPaneSession(next.runId, 0)}`],
				{ encoding: "utf8" },
			).stdout;
			expect(started).toContain("PI_SERVER_DIR=");
			expect(started).not.toContain(secret);
			const commands = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" })
				.stdout.split("\n")
				.filter((line) => line.includes(basename(base)))
				.join("\n");
			const panes = spawnSync("tmux", ["-S", real.tmux.socket, "list-panes", "-a", "-F", "#{pane_start_command}"], {
				encoding: "utf8",
			}).stdout;
			expect(`${commands}${panes}`).not.toContain(secret);
			writeFileSync(nextDone, "");
		},
	);

	it("opens from its orchestrator's panel by switching the terminal to its pane, and ← goes back", async () => {
		const real = await startOrchestrator();
		pi = real;
		const gate = join(real.cwd, "look.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", background: true } },
			{ text: "waiting for look" },
			{ text: "read the report" },
		]);
		real.script("look", [{ text: "Looked.", until: gate }]);
		const orchestrator = real.start(["--", "delegate"]);
		real.attach(orchestrator);
		await real.waitForRequests("main", 2);
		await real.waitForRequests("look", 1);
		const { runId } = runRecord(real.agentDir, "look");
		const pane = runPaneSession(runId, 0);
		const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
		await waitFor(() => expect(screen()).toMatch(/^\s+look\s+explorer\s/m));

		real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
		await waitFor(() => expect(real.shown()).toBe(pane));
		real.tmux.sendKeys(pane, ["Left"]);
		await waitFor(() => expect(real.shown()).toBe(orchestrator));

		writeFileSync(gate, "");
		await real.waitForRequests("main", 3);
		await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
	});

	it(
		"resumes once finished in a pane the user types its next instruction in, opened from /tasks; its orchestrator is told of it (#357)",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator([...DEFAULT_EXTENSIONS, "background-bash"]);
			pi = real;
			real.script("main", [
				{ tool: "subagent", args: { agent: "explorer", name: "kept", task: "Remember PELICAN." } },
				{ text: "kept remembered" },
				{ text: "read its next report" },
			]);
			real.script("kept", [{ text: "Remembered." }, { text: "You also said HERON." }]);
			const orchestrator = real.start(["--", "delegate"]);
			real.attach(orchestrator);
			await real.waitForRequests("main", 2);
			const { runId } = runRecord(real.agentDir, "kept");
			await waitFor(() => expect(runNamed(real.agentDir, "kept").record.status).toBe("closed"));
			await waitFor(() => expect(real.tmux.hasSession(runPaneSession(runId, 0))).toBe(false));

			const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
			await waitFor(() => expect(screen()).toContain("kept remembered"));
			real.tmux.sendKeys(orchestrator, ["/tasks", "Enter"]);
			await waitFor(() => expect(screen()).toMatch(/Done \(1\)/));
			real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
			const pane = runPaneSession(runId, 1);
			await waitFor(() => expect(real.shown()).toBe(pane));
			await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Remembered."));
			expect(real.requests("kept")).toHaveLength(1);

			real.tmux.sendKeys(pane, ["Also remember HERON.", "Enter"]);
			const kept = await real.waitForRequests("kept", 2);
			expect(conversation(kept[1]).at(-1)?.text).toBe("Also remember HERON.");
			const main = await real.waitForRequests("main", 3);
			expect(conversation(main[2]).at(-1)?.text).toContain("You also said HERON.");
			expect(notes(main[2])).toEqual([
				`The user instructed subagent "kept" (${runId}) directly: Also remember HERON.`,
			]);
			await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
			await waitFor(() => expect(real.shown()).toBe(orchestrator));
		},
	);

	it("tells its orchestrator of each prompt the user types in its pane while it works, without a turn, and of none its orchestrator sent (#357)", async () => {
		const real = await startOrchestrator();
		pi = real;
		const gate = join(real.cwd, "look.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", background: true } },
			{ text: "waiting for look" },
			{ tool: "subagent_message", args: { to: "look", content: "Also say OSPREY." } },
			{ text: "told look" },
			{ text: "read the report" },
		]);
		real.script("look", [
			{ text: "Looked.", until: gate },
			{ text: "Said HERON." },
			{ text: "Said IBIS." },
			{ text: "Said them all." },
		]);
		const orchestrator = real.start(["--", "delegate"]);
		real.attach(orchestrator);
		await real.waitForRequests("main", 2);
		await real.waitForRequests("look", 1);
		const { runId } = runRecord(real.agentDir, "look");
		const pane = runPaneSession(runId, 0);
		const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
		await waitFor(() => expect(screen()).toMatch(/^\s+look\s+explorer\s/m));
		real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
		await waitFor(() => expect(real.shown()).toBe(pane));

		real.tmux.sendKeys(pane, ["Also say HERON.", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Also say HERON."));
		real.tmux.sendKeys(pane, ["And say IBIS.", "Enter"]);
		await waitFor(() => expect(screen()).toContain("And say IBIS."));
		expect(real.requests("main")).toHaveLength(2);

		real.tmux.moveClients(pane, orchestrator);
		await waitFor(() => expect(real.shown()).toBe(orchestrator));
		real.tmux.sendKeys(orchestrator, ["tell look"]);
		await waitFor(() => expect(screen()).toContain("tell look"));
		real.tmux.sendKeys(orchestrator, ["Enter"]);
		await waitFor(() => expect(real.requests("main").length).toBeGreaterThanOrEqual(3));
		const told = real.requests("main");
		expect(conversation(told[2]).map(({ text }) => text)).toContain("tell look");
		const typed = [
			`The user instructed subagent "look" (${runId}) directly: Also say HERON.`,
			`The user instructed subagent "look" (${runId}) directly: And say IBIS.`,
		];
		expect(notes(told[2])).toEqual(typed);
		await real.waitForRequests("main", 4);

		writeFileSync(gate, "");
		const look = await real.waitForRequests("look", 4);
		expect(conversation(look[3]).at(-1)?.text).toContain("Also say OSPREY.");
		const main = await real.waitForRequests("main", 5);
		expect(conversation(main[4]).at(-1)?.text).toContain("Said them all.");
		expect(notes(main[4])).toEqual(typed);
	}, 60_000);

	it(
		"starts nothing when opened finished with every slot taken, and says why; opened again once one is free, it resumes (#353)",
		{ timeout: piStartsTimeout(3) },
		async () => {
			const real = await startOrchestrator([...DEFAULT_EXTENSIONS, "background-bash"]);
			pi = real;
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), subagents: { maxActive: 1, panes: true } }),
			);
			const gate = join(real.cwd, "busy.go");
			real.script("main", [
				{ tool: "subagent", args: { agent: "explorer", name: "kept", task: "Remember PELICAN." } },
				{ tool: "subagent", args: { agent: "explorer", name: "busy", task: "Hold.", background: true } },
				{ text: "waiting for busy" },
				{ text: "busy is done" },
				{ text: "read its next report" },
			]);
			real.script("kept", [{ text: "Remembered." }, { text: "You also said HERON." }]);
			real.script("busy", [{ text: "Held.", until: gate }]);
			const orchestrator = real.start(["--", "delegate"]);
			real.attach(orchestrator);
			await real.waitForRequests("busy", 1);
			await real.waitForRequests("main", 3);
			const { runId } = runRecord(real.agentDir, "kept");
			const record = () => runNamed(real.agentDir, "kept").record;
			await waitFor(() => expect(record().status).toBe("closed"));
			const before = record();
			const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
			const openKept = async () => {
				real.tmux.sendKeys(orchestrator, ["/tasks", "Enter"]);
				await waitFor(() => expect(screen()).toMatch(/Done \(\d\)/));
				const rows = screen()
					.split("\n")
					.filter((line) => line.includes("explorer: "));
				const at = rows.findIndex((line) => line.includes("Remember PELICAN"));
				expect(at).toBeGreaterThanOrEqual(0);
				real.tmux.sendKeys(orchestrator, [...Array(at).fill("Down"), "Enter"]);
			};

			await openKept();
			await waitFor(() => expect(screen()).toMatch(/No slot is free for kept \(1 of 1 runs active\)/));
			expect(screen()).not.toMatch(/waiting for 2/);
			expect(record()).toMatchObject({ status: "closed", generation: 0, summaryText: before.summaryText });

			writeFileSync(gate, "");
			const main = await real.waitForRequests("main", 4);
			expect(conversation(main[3]).at(-1)?.text).toContain("Held.");
			await waitFor(() =>
				expect(real.tmux.hasSession(runPaneSession(runRecord(real.agentDir, "busy").runId, 0))).toBe(false),
			);
			expect(real.tmux.hasSession(runPaneSession(runId, 1))).toBe(false);
			expect(record()).toMatchObject({ status: "closed", generation: 0, summaryText: "Remembered." });
			expect(real.requests("kept")).toHaveLength(1);

			await openKept();
			const pane = runPaneSession(runId, 1);
			await waitFor(() => expect(real.shown()).toBe(pane));
			await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Remembered."));
			real.tmux.sendKeys(pane, ["Also remember HERON.", "Enter"]);
			const kept = await real.waitForRequests("kept", 2);
			expect(conversation(kept[1]).at(-1)?.text).toBe("Also remember HERON.");
			const next = await real.waitForRequests("main", 5);
			expect(conversation(next[4]).at(-1)?.text).toContain("You also said HERON.");
		},
	);

	it(
		"ends with nothing done when the user looks at a finished run and leaves without typing",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator([...DEFAULT_EXTENSIONS, "background-bash"]);
			pi = real;
			real.script("main", [
				{ tool: "subagent", args: { agent: "explorer", name: "kept", task: "Remember PELICAN." } },
				{ text: "kept remembered" },
				{ text: "nothing more" },
			]);
			real.script("kept", [{ text: "Remembered." }]);
			const orchestrator = real.start(["--", "delegate"]);
			real.attach(orchestrator);
			await real.waitForRequests("kept", 1);
			const { runId, dir } = runRecord(real.agentDir, "kept");
			const record = () => runNamed(real.agentDir, "kept").record;
			await waitFor(() => expect(record().status).toBe("closed"));
			const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
			await waitFor(() => expect(screen()).toContain("kept remembered"));

			real.tmux.sendKeys(orchestrator, ["/tasks", "Enter"]);
			await waitFor(() => expect(screen()).toMatch(/Done \(1\)/));
			real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
			const pane = runPaneSession(runId, 1);
			await waitFor(() => expect(real.shown()).toBe(pane));
			await waitFor(() => expect(real.tmux.capture(pane, 200).join("\n")).toContain("Remembered."));
			real.tmux.sendKeys(pane, ["Left"]);
			await waitFor(() => expect(real.shown()).toBe(orchestrator));

			await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
			await waitFor(() =>
				expect(record()).toMatchObject({ status: "closed", generation: 1, summaryText: "Remembered." }),
			);
			await new Promise((resolve) => setTimeout(resolve, 1000));
			expect(real.requests("kept")).toHaveLength(1);
			expect(real.requests("main")).toHaveLength(2);
			expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("Remembered.");
		},
	);

	it("holds its work for the user after Esc in its pane, and ends as stopped once they leave", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", background: true } },
			{ text: "waiting for look" },
			{ text: "the user stopped it" },
		]);
		real.script("look", [{ text: "Never.", until: join(real.cwd, "never") }]);
		const orchestrator = real.start(["--", "delegate"]);
		real.attach(orchestrator);
		await real.waitForRequests("main", 2);
		await real.waitForRequests("look", 1);
		const { runId, dir } = runRecord(real.agentDir, "look");
		const pane = runPaneSession(runId, 0);
		const screen = () => real.tmux.capture(orchestrator, 80).join("\n");
		await waitFor(() => expect(screen()).toMatch(/^\s+look\s+explorer\s/m));
		real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
		await waitFor(() => expect(real.shown()).toBe(pane));

		real.tmux.sendKeys(pane, ["Escape"]);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(real.tmux.hasSession(pane)).toBe(true);
		real.tmux.sendKeys(pane, ["Left"]);
		await waitFor(() => expect(real.shown()).toBe(orchestrator));
		await waitFor(() => expect(real.tmux.hasSession(pane)).toBe(false));
		expect(reportOf(dir, 1)?.outcome).toEqual({
			status: "stopped",
			error: "the user stopped its work in its pane",
		});
		const main = await real.waitForRequests("main", 3);
		expect(conversation(main[2]).at(-1)?.text).toContain("the user stopped its work in its pane");
	});

	it(
		"ends as stopped when its pane is ended from outside: its orchestrator gets its Report, its changes are kept",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			writeFileSync(join(real.cwd, "a.txt"), "one\n");
			for (const args of [
				["init", "-q"],
				["add", "."],
				["commit", "-q", "-m", "start"],
			]) {
				spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], {
					cwd: real.cwd,
				});
			}
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), subagents: { maxActive: 1 } }),
			);
			const writer = { name: "writer", description: "Edits.", instructions: "Edit.", tools: ["read", "write"] };
			const nextGo = join(real.cwd, "next.go");
			real.script("main", [
				{ tool: "subagent", args: { agent: writer, name: "edit", task: "Edit.", background: true } },
				{
					tool: "subagent",
					args: { agent: "explorer", name: "next", task: "Look.", background: true },
					until: nextGo,
				},
				...Array(4).fill({ text: "waiting" }),
			]);
			real.script("edit", [
				{ tool: "write", args: { path: "new.txt", content: "new\n" } },
				{ text: "Never.", until: join(real.cwd, "never") },
			]);
			real.script("next", [{ text: "Next." }]);
			real.start(["--", "delegate"]);
			await real.waitForRequests("edit", 2);
			writeFileSync(nextGo, "");
			await waitFor(() => expect(runNamed(real.agentDir, "next").record.status).toBe("starting"));
			expect(real.requests("next")).toEqual([]);
			const { runId } = runRecord(real.agentDir, "edit");
			const pane = runPaneSession(runId, 0);

			expect(spawnSync("tmux", ["-S", real.tmux.socket, "kill-session", "-t", `=${pane}`]).status).toBe(0);
			const told = () =>
				real
					.requests("main")
					.flatMap(conversation)
					.find(({ text }) => text.includes("Outcome: stopped"))?.text;
			await waitFor(() => expect(told()).toBeDefined());
			const report = told() ?? "";
			expect(report).toContain("Outcome: stopped: its pane was ended.");
			expect(report).toMatch(/^Changes since its baseline: A new\.txt$/m);
			const workspace = /^Workspace: (.+?), an isolated Git worktree/m.exec(report)?.[1] ?? "";
			expect(readFileSync(join(workspace, "new.txt"), "utf8")).toBe("new\n");
			await waitFor(() => expect(runNamed(real.agentDir, "edit").record).toMatchObject({ status: "closed" }));
			await real.waitForRequests("next", 1);
		},
	);

	it("ends as stopped when its pane is ended and its pi does not end on it: the pi is killed after a grace", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", background: true } },
			...Array(3).fill({ text: "waiting" }),
		]);
		real.script("look", [{ text: "Never.", until: join(real.cwd, "never") }]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("look", 1);
		const { runId, dir } = runRecord(real.agentDir, "look");
		const child = Number(storedHost(dir).childPid);
		expect(child).toBeGreaterThan(0);

		process.kill(child, "SIGSTOP");
		expect(
			spawnSync("tmux", ["-S", real.tmux.socket, "kill-session", "-t", `=${runPaneSession(runId, 0)}`]).status,
		).toBe(0);
		const told = () =>
			real
				.requests("main")
				.flatMap(conversation)
				.find(({ text }) => text.includes("Outcome: stopped"))?.text;
		await waitFor(() => expect(told()).toBeDefined());
		expect(told()).toContain("Outcome: stopped: its pane was ended.");
		expect(told()).toContain("Process: exited with signal SIGKILL");
	}, 60_000);

	it("leaves a Resume as it was when the daemon has no environment for its host", async () => {
		const real = await startOrchestrator();
		pi = real;
		const resume = join(real.cwd, "resume.go");
		const hostGo = join(real.cwd, "host.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "kept", task: "Remember PELICAN." } },
			{ tool: "subagent_resume", args: { agent: "kept", task: "Look again." }, until: resume },
			...Array(3).fill({ text: "waiting" }),
		]);
		real.script("kept", [{ text: "Remembered." }, { text: "Looked again." }]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("kept", 1);
		const { runId, dir } = runRecord(real.agentDir, "kept");
		const record = () => runNamed(real.agentDir, "kept").record;
		await waitFor(() => expect(record()).toMatchObject({ status: "closed", generation: 0 }));
		const pane = runPaneSession(runId, 1);
		gatedHost(real, pane, dir, hostGo);
		writeFileSync(resume, "");
		await waitFor(() => expect(record()).toMatchObject({ status: "running", generation: 1 }));

		await real.client.takeRunEnv(pane);
		writeFileSync(hostGo, "");
		await waitFor(() =>
			expect(record()).toMatchObject({
				status: "closed",
				generation: 1,
				errorMessage: expect.stringMatching(/^It did not start: the daemon restarted/),
			}),
		);
		expect(real.requests("kept")).toHaveLength(1);
	}, 60_000);

	it(
		"gives its model the same system prompt and tools as a run of the same role on RPC, byte for byte",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const settings = join(real.agentDir, "settings.json");
			const panes = (on: boolean) =>
				writeFileSync(
					settings,
					JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), subagents: { panes: on } }),
				);
			panes(false);
			const second = join(real.cwd, "second.go");
			real.script("main", [
				{ tool: "subagent", args: { agent: "explorer", name: "rpc", task: "Look." } },
				{ tool: "subagent", args: { agent: "explorer", name: "pane", task: "Look." }, until: second },
				{ text: "done" },
			]);
			real.script("rpc", [{ text: "Looked." }]);
			real.script("pane", [{ text: "Looked." }]);
			real.start(["--", "delegate"]);
			const [rpc] = await real.waitForRequests("rpc", 1);
			panes(true);
			writeFileSync(second, "");
			const [pane] = await real.waitForRequests("pane", 1);
			expect(real.tmux.hasSession(runPaneSession(runRecord(real.agentDir, "pane").runId, 0))).toBe(true);

			const context = (request: FauxRequest) =>
				JSON.stringify(
					request.messages.map(({ role, content, sections, toolsAdded, toolsRemoved }) => ({
						role,
						content,
						sections,
						toolsAdded,
						toolsRemoved,
					})),
				);
			expect(real.tmux.hasSession(runPaneSession(runRecord(real.agentDir, "rpc").runId, 0))).toBe(false);
			expect(context(rpc)).toContain("You are `explorer`");
			expect(context(rpc)).toContain("subagent_message");
			expect(context(pane)).toBe(context(rpc));
		},
	);
});
