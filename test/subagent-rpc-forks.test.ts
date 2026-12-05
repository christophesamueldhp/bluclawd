import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { storeLaunch } from "../ext/subagents/generation-state.ts";
import { readinessMs } from "./helpers/heartbeats.ts";
import {
	conversation,
	FAUX,
	FAUX_ANTHROPIC,
	fixturePiCli,
	hasTmux,
	type RealPi,
	startRealPi,
	toolNames,
} from "./helpers/real-pi.ts";
import { runNamed } from "./helpers/run-files.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

describe.skipIf(!hasTmux)("forked runs", () => {
	let real: RealPi | undefined;
	afterEach(async () => {
		await real?.stop();
		real = undefined;
	});

	it(
		"discards the full snapshot when the host uses a different pi version",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const pi = await startRealPi({ fauxAnthropic: true });
			real = pi;
			pi.script("followup", [{ text: "Confirmed." }]);
			const runDir = join(pi.agentDir, "version-mismatch");
			const source = join(runDir, "fork-source", "snapshot.jsonl");
			const systemPrompt = join(runDir, "fork-system-prompt.md");
			mkdirSync(join(runDir, "fork-source"), { recursive: true });
			writeFileSync(source, "Full transcript with tool-only evidence.");
			writeFileSync(systemPrompt, "You are checking evidence.");
			storeLaunch(runDir, {
				args: ["--mode", "rpc", "--name", "followup", "--model", "anthropic/faux-1", "--thinking", "off"],
				cwd: pi.cwd,
				agentDir: pi.agentDir,
				prompt: "Stripped conversation. Check the evidence.",
				model: { provider: "anthropic", id: "faux-1", thinkingLevel: "off" },
				generation: 0,
				fork: { systemPrompt, full: { source, version: "0.0.0", task: "Check the evidence." } },
			});
			const host = fileURLToPath(new URL("../ext/subagents/rpc-host.ts", import.meta.url));
			const child = spawnSync(process.execPath, [host, runDir], { timeout: readinessMs, encoding: "utf8" });
			expect(child.status, child.error?.message ?? child.stderr).toBe(0);
			const [request] = await pi.waitForRequests("followup", 1);
			expect(conversation(request).at(-1)?.text).toBe("Stripped conversation. Check the evidence.");
			expect(existsSync(source)).toBe(false);
		},
	);

	it.each([false, true])(
		"keeps the Anthropic prefix and explains each fork's launch when the daemon started with another pi, with panes=%s",
		{ timeout: piStartsTimeout(3) },
		async (runsInPanes) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX_ANTHROPIC);
			const pi = await startRealPi({
				fauxAnthropic: true,
				runsInPanes,
				daemonPiRoot: (base) => dirname(fixturePiCli(join(base, "daemon-pi"), "0.0.0")),
			});
			real = pi;
			const daemon = await pi.client.getDaemonInfo();
			expect(daemon.buildId).toEqual(expect.stringMatching(/\|0\.0\.0$/));
			writeFileSync(join(pi.cwd, "fixture.txt"), "Tool result in the cached prefix.");
			execFileSync("git", ["init", "-q"], { cwd: pi.cwd });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.com",
					"-c",
					"commit.gpgsign=false",
					"commit",
					"--allow-empty",
					"-qm",
					"start",
				],
				{ cwd: pi.cwd },
			);
			const tasks = [
				{ name: "followup", task: "Check that evidence.", tools: ["read", "write"] },
				{ name: "second", task: "Verify the same evidence independently.", tools: ["read"] },
			];
			pi.script("main", [
				{ tool: "read", args: { path: "fixture.txt" } },
				{
					calls: [
						{ tool: "subagent", args: { tasks } },
						{ tool: "read", args: { path: "fixture.txt" } },
					],
				},
				{ text: "Done." },
			]);
			pi.script("followup", [{ text: "Confirmed." }]);
			pi.script("second", [{ text: "Verified." }]);
			pi.start(["--", "Read the evidence and delegate a follow-up."]);
			const [, prefix, report] = await pi.waitForRequests("main", 3);
			expect((await pi.client.getDaemonInfo()).pid).toBe(daemon.pid);
			const batchReport = conversation(report).find((message) => message.toolName === "subagent")?.text;
			expect(batchReport).toContain("Confirmed.");
			expect(batchReport).toContain("Verified.");
			const launch = report.messages.slice(prefix.messages.length).find((message) => message.role === "assistant");
			assert(Array.isArray(launch?.content));
			const [subagent, read] = launch.content;
			assert(subagent && "id" in subagent && read && "id" in read);
			for (const { name, task, tools } of tasks) {
				const [fork] = pi.requests(name);
				expect(fork).toMatchObject({ provider: "anthropic", piVersion: prefix.piVersion });
				expect(JSON.stringify(fork.messages.slice(0, prefix.messages.length))).toBe(
					JSON.stringify(prefix.messages),
				);
				const suffix = fork.messages.slice(prefix.messages.length).filter((message) => message.role !== "system");
				expect(suffix).toEqual([
					launch,
					expect.objectContaining({
						role: "toolResult",
						toolName: "subagent",
						toolCallId: subagent.id,
						content: [
							{
								type: "text",
								text: "This subagent call started you as a forked run. Your task follows in the next user message.",
							},
						],
						isError: false,
					}),
					expect.objectContaining({
						role: "toolResult",
						toolName: "read",
						toolCallId: read.id,
						content: [{ type: "text", text: "This tool result is not available in the fork." }],
					}),
					expect.objectContaining({ role: "user" }),
				]);
				expect(conversation(fork).at(-1)?.text).toContain(task);
				expect(JSON.stringify(fork.messages)).not.toContain("No result provided");
				expect(toolNames(fork)).toEqual(tools);
			}
			const [fork] = pi.requests("followup");
			const record = runNamed(pi.agentDir, "followup").record;
			expect(record).toMatchObject({
				kind: runsInPanes ? "pane" : "rpc",
				cwd: expect.stringContaining("/worktrees/"),
				usage: { output: 3 },
			});
			const patches = fork.messages.slice(prefix.messages.length).filter((message) => message.role === "system");
			expect(patches.some((message) => message.sections?.cwd?.includes(record.cwd))).toBe(true);
		},
	);

	it(
		"includes a stripped conversation ahead of the task on a provider other than Anthropic",
		{ timeout: piStartsTimeout(2) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			pi.script("main", [
				{ text: "TOO OLD ".repeat(12_000) },
				{ tool: "read", args: { path: "fixture.txt" } },
				{ text: "The prior answer is quartz." },
				{
					tool: "subagent",
					args: { name: "followup", task: "Check the conclusion.", tools: ["read"] },
				},
				{ text: "Done." },
			]);
			pi.script("followup", [{ text: "Confirmed." }]);
			writeFileSync(join(pi.cwd, "fixture.txt"), "tool-only evidence");
			const pane = pi.start(["--model", "faux/faux-2", "--thinking", "low", "--", "An older question."]);
			await pi.waitForRequests("main", 1);
			await waitFor(async () => expect((await pi.tmux.captureAsync(pane, 30)).join("\n")).toContain("TOO OLD"));
			pi.tmux.sendKeys(pane, ["Remember the first question.", "Enter"]);
			await pi.waitForRequests("main", 3);
			await waitFor(async () =>
				expect((await pi.tmux.captureAsync(pane, 100)).join("\n")).toContain("The prior answer is quartz."),
			);
			pi.tmux.sendKeys(pane, ["Delegate the follow-up.", "Enter"]);
			const main = await pi.waitForRequests("main", 5);
			expect(conversation(main[4]).at(-1)?.text).toContain("Confirmed.");
			const [fork] = pi.requests("followup");
			expect(fork).toMatchObject({ model: "faux-2", reasoning: "low" });
			expect(conversation(fork)).toEqual([
				{
					role: "user",
					text: expect.stringMatching(
						/Remember the first question\.[\s\S]*The prior answer is quartz\.[\s\S]*Delegate the follow-up\.[\s\S]*Check the conclusion\./,
					),
				},
			]);
			expect(conversation(fork)[0].text).not.toContain("tool-only evidence");
			expect(conversation(fork)[0].text).not.toMatch(/TOO OLD|An older question/);
			expect(conversation(fork)[0].text.length).toBeLessThan(80_000);
			expect(runNamed(pi.agentDir, "followup").record.cwd).toBe(realpathSync(pi.cwd));
		},
	);

	it("admits a batch and nested fork and refuses invalid combinations", { timeout: piStartsTimeout(6) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		const lead = {
			name: "relay",
			description: "Delegates.",
			instructions: "Pass work along.",
			tools: ["read", "subagent"],
		};
		const reader = { name: "reader", description: "Reads.", instructions: "Read.", tools: ["read"] };
		pi.script("main", [
			{ tool: "subagent", args: { task: "Fork with model.", model: "inherit" }, expectError: true },
			{ tool: "subagent", args: { task: "Fork with thinking.", thinkingLevel: "inherit" }, expectError: true },
			{ tool: "subagent", args: { chain: [{ task: "Fork in a chain." }] }, expectError: true },
			{
				tool: "subagent",
				args: {
					tasks: [
						{ name: "batch-fork", task: "Read only.", tools: ["read", "bash"], disallowedTools: ["bash"] },
						{ name: "review", agent: "reviewer", task: "Review independently." },
						{ name: "lead", agent: lead, task: "Delegate your own context." },
					],
				},
			},
			{ text: "Done." },
		]);
		pi.script("batch-fork", [{ text: "Checked." }]);
		pi.script("review", [{ text: "Reviewed." }]);
		pi.script("lead", [
			{ tool: "subagent", args: { name: "nested-fork", task: "Delegate a read.", tools: ["read", "subagent"] } },
			{ text: "Led." },
		]);
		pi.script("nested-fork", [
			{ tool: "subagent", args: { task: "Try to fork again." }, expectError: true },
			{ tool: "subagent", args: { name: "reader", agent: reader, task: "Read this." } },
			{ text: "Delegated." },
		]);
		pi.script("reader", [{ text: "Read." }]);
		pi.start(["--", "Only the root hears this instruction."]);
		const main = await pi.waitForRequests("main", 5);
		expect(conversation(main[1]).at(-1)?.text).toContain("inherits its model and thinking level");
		expect(conversation(main[2]).at(-1)?.text).toContain("inherits its model and thinking level");
		expect(conversation(main[3]).at(-1)?.text).toContain("A chain step cannot fork");
		expect(conversation(main[4]).at(-1)?.text).toMatch(/Checked\.[\s\S]*Reviewed\.[\s\S]*Led\./);
		const [batchFork] = pi.requests("batch-fork");
		expect(toolNames(batchFork)).toContain("read");
		expect(toolNames(batchFork)).not.toContain("bash");
		expect(runNamed(pi.agentDir, "batch-fork").record.cwd).toBe(realpathSync(pi.cwd));
		expect(conversation(batchFork)[0].text).toContain("Only the root hears");
		for (const name of ["review", "lead", "nested-fork", "reader"]) {
			expect(conversation(pi.requests(name)[0])[0].text).not.toContain("Only the root hears");
		}
		const [nested, refused, reported] = pi.requests("nested-fork");
		expect(conversation(nested)[0].text).toContain("Delegate your own context.");
		expect(conversation(refused).at(-1)?.text).toContain("A forked run cannot launch another fork");
		expect(conversation(reported).at(-1)?.text).toContain("Read.");
	});
});
