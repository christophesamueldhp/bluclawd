import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversation, FAUX, FAUX_ANTHROPIC, hasTmux, type RealPi, startRealPi } from "./helpers/real-pi.ts";
import { reportOf, runNamed } from "./helpers/run-files.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const relay = {
	name: "relay",
	description: "Delegates research.",
	instructions: "Ask another run to research.",
	tools: ["subagent", "read", "grep", "find", "ls"],
};

describe.skipIf(!hasTmux)("an RPC run's token budget", () => {
	let real: RealPi | undefined;
	afterEach(async () => {
		await real?.stop();
		real = undefined;
	});

	it("finishes the tool turn that reaches the budget, then stores one Report", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi({ runsInPanes: true });
		real = pi;
		writeFileSync(join(pi.cwd, "notes.txt"), "PELICAN\n");
		pi.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Read notes.txt.", tokenBudget: 1 } },
			{ text: "Read the Report." },
		]);
		pi.script("look", [{ tool: "read", args: { path: "notes.txt" } }, { text: "The codeword was PELICAN." }]);
		pi.start(["-p", "--", "Delegate the look."]);
		const [, reply] = await pi.waitForRequests("main", 2);
		const [first, last] = pi.requests("look");
		expect(conversation(first).at(-1)?.text).toContain("Token budget: 1 token for this generation");
		expect(conversation(last).find(({ role }) => role === "toolResult")?.text).toContain("PELICAN");
		expect(conversation(last).at(-1)?.text).toContain("Write your Report now without calling tools.");
		expect(conversation(reply).at(-1)?.text).toContain("The codeword was PELICAN.");
		const { record, runDir } = runNamed(pi.agentDir, "look");
		expect(record).toMatchObject({ kind: "rpc", status: "closed", budgetReached: true });
		expect(reportOf(runDir, 1)?.text).toBe(
			`Budget reached: ${record.usage.totalTokens} of 1 tokens\nThe codeword was PELICAN.`,
		);
		expect(pi.requests("look")).toHaveLength(2);
	});

	it("stores no Report when the final turn only tries to call a tool", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		writeFileSync(join(pi.cwd, "notes.txt"), "PELICAN\n");
		pi.script("main", [
			{
				tool: "subagent",
				args: { agent: "explorer", name: "look", task: "Look.", tokenBudget: 1 },
				expectError: true,
			},
			{ text: "No Report." },
		]);
		pi.script("look", [{ text: "Still looking." }, { tool: "read", args: { path: "notes.txt" }, expectError: true }]);
		pi.start(["-p", "--", "Delegate the look."]);
		const [, reply] = await pi.waitForRequests("main", 2);
		expect(conversation(reply).at(-1)?.text).toContain("no Report was stored");
		const { record, runDir } = runNamed(pi.agentDir, "look");
		expect(record).toMatchObject({
			status: "failed",
			errorMessage: expect.stringContaining("The run's host ended before its pi did"),
		});
		expect(record.budgetReached).toBeUndefined();
		expect(reportOf(runDir, 1)).toBeUndefined();
		expect(readFileSync(record.transcriptPath ?? "", "utf8")).toContain("The final Report turn cannot call tools.");
		expect(pi.requests("look")).toHaveLength(2);
	});

	it.each(["rpc", "pane"])(
		"lets a Nested run set its child's budget on %s runs",
		{ timeout: piStartsTimeout(2) },
		async (kind) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi({ runsInPanes: kind === "pane" });
			real = pi;
			pi.script("main", [
				{
					tool: "subagent",
					args: { agent: relay, name: "lead", task: "Delegate to an explorer.", tokenBudget: 1 },
				},
				{ text: "Read the Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", tokenBudget: 1 } },
				{ text: "Delegated the look." },
			]);
			pi.script("look", [{ text: "Still looking." }, { text: "Looked." }]);
			pi.start(["--", "Delegate the research."]);
			await pi.waitForRequests("main", 2);
			const [, reply] = pi.requests("lead");
			const look = runNamed(pi.agentDir, "look");
			expect(look.record).toMatchObject({ kind, status: "closed", budgetReached: true });
			expect(conversation(reply).find(({ role }) => role === "toolResult")?.text).toContain(
				`Budget reached: ${look.record.usage.totalTokens} of 1 tokens\nLooked.`,
			);
			const lead = runNamed(pi.agentDir, "lead");
			expect(lead.record).toMatchObject({ kind, status: "closed", budgetReached: true });
			expect(reportOf(lead.runDir, 1)?.text).toBe(
				`Budget reached: ${lead.record.usage.totalTokens} of 1 tokens\nDelegated the look.`,
			);
		},
	);

	it("excludes a Forked run's copied prefix from its budget count", { timeout: piStartsTimeout(2) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX_ANTHROPIC);
		const pi = await startRealPi({ fauxAnthropic: true });
		real = pi;
		pi.script("main", [
			{ text: "Earlier work." },
			{ tool: "subagent", args: { name: "look", task: "Continue the look.", tokenBudget: 1, tools: ["read"] } },
			{ text: "Read the Report." },
		]);
		pi.script("look", [{ text: "Looked." }, { text: "Here is the Report." }]);
		const orchestrator = pi.start(["--", "Look around."]);
		await waitFor(() => expect(pi.tmux.capture(orchestrator, 80).join("\n")).toContain("Earlier work."));
		pi.tmux.sendKeys(orchestrator, ["Delegate the follow-up.", "Enter"]);
		await pi.waitForRequests("main", 3);
		const [first] = pi.requests("look");
		expect(conversation(first)).toContainEqual({ role: "assistant", text: "Earlier work." });
		const { record, runDir } = runNamed(pi.agentDir, "look");
		expect(record).toMatchObject({ kind: "rpc", budgetReached: true, usage: { output: 7 } });
		expect(reportOf(runDir, 1)?.text).toBe(
			`Budget reached: ${record.usage.totalTokens} of 1 tokens\nHere is the Report.`,
		);
	});

	it("gives a Resume the full budget and keeps the previous Report", { timeout: piStartsTimeout(2) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		const resume = join(pi.agentDir, "resume.go");
		const finish = join(pi.agentDir, "finish.go");
		pi.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Remember PELICAN.", tokenBudget: 1 } },
			{ tool: "subagent_resume", args: { agent: "look", task: "Also remember HERON." }, until: resume },
			{ text: "Wait for the Report." },
			{ text: "Read the second Report." },
		]);
		pi.script("look", [
			{ text: "Remembered PELICAN." },
			{ text: "First Report." },
			{ text: "Remembered HERON too.", until: finish },
			{ text: "Second Report." },
		]);
		pi.start(["--", "Delegate the look."]);
		await pi.waitForRequests("main", 2);
		const { record: first, runDir } = runNamed(pi.agentDir, "look");
		expect(first).toMatchObject({ kind: "rpc", status: "closed", generation: 0, budgetReached: true });
		writeFileSync(resume, "");
		const [, , resumed] = await pi.waitForRequests("look", 3);
		const messages = conversation(resumed);
		expect(messages).toContainEqual({ role: "assistant", text: "First Report." });
		expect(messages.at(-1)?.text).toContain("Also remember HERON.\n\nToken budget: 1 token for this generation");
		const current = runNamed(pi.agentDir, "look").record;
		expect(current.generation).toBe(1);
		expect(current.budgetReached).toBeUndefined();
		writeFileSync(finish, "");
		await pi.waitForRequests("main", 4);
		const last = runNamed(pi.agentDir, "look").record;
		expect(last).toMatchObject({ status: "closed", generation: 1, budgetReached: true });
		expect(reportOf(runDir, 1)?.text).toBe(`Budget reached: ${first.usage.totalTokens} of 1 tokens\nFirst Report.`);
		expect(reportOf(runDir, 2)?.text).toBe(
			`Budget reached: ${last.usage.totalTokens - first.usage.totalTokens} of 1 tokens\nSecond Report.`,
		);
	});
});
