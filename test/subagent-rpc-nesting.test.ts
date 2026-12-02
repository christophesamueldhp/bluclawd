import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPaneSession } from "../daemon/run-queue.ts";
import { conversation, FAUX, hasTmux, type RealPi, startRealPi, toolNames } from "./helpers/real-pi.ts";
import { definitionOf, runDirOf, runNamed } from "./helpers/run-files.ts";
import { nothingWithin, piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const relay = {
	name: "relay",
	description: "Delegates research.",
	instructions: "Ask another run to research.",
	tools: ["subagent", "read"],
};

function setDepth(real: RealPi, maxDepth: number | string, projectDepth: number): void {
	const global = join(real.agentDir, "settings.json");
	writeFileSync(
		global,
		JSON.stringify({ ...JSON.parse(readFileSync(global, "utf8")), subagents: { panes: false, maxDepth } }),
	);
	const project = join(real.cwd, ".pi");
	mkdirSync(project);
	writeFileSync(join(project, "settings.json"), JSON.stringify({ subagents: { maxDepth: projectDepth } }));
}

describe.skipIf(!hasTmux)("nested runs", () => {
	let real: RealPi | undefined;
	afterEach(async () => {
		await real?.stop();
		real = undefined;
	});

	it.each(["RPC", "pane"])(
		"holds a %s orchestrator run's Report until its explorer's Report reaches it",
		{ timeout: piStartsTimeout(3) },
		async (kind) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi({ runsInPanes: kind === "pane" });
			real = pi;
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
			const gate = join(pi.agentDir, "explorer.go");
			pi.script("main", [
				{
					tool: "subagent",
					args: { agent: "general-purpose", name: "fixer", task: "Ask an explorer and report." },
				},
				{ text: "received the Report" },
			]);
			pi.script("fixer", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Find the answer.", background: true } },
				{ text: "Waiting for the explorer." },
				{ text: "The explorer found quartz. I'll use it." },
			]);
			pi.script("look", [{ text: "The answer is quartz.", until: gate }]);
			pi.start(["--", "delegate"]);
			await pi.waitForRequests("look", 1);
			const lookPane = runPaneSession(runNamed(pi.agentDir, "look").record.runId, 0);
			expect(pi.tmux.hasSession(lookPane)).toBe(kind === "pane");
			const [fixer] = await pi.waitForRequests("fixer", 2);
			expect(toolNames(fixer)).toContain("subagent");

			await nothingWithin(300);
			expect(pi.requests("main")).toHaveLength(1);

			writeFileSync(gate, "");
			const nestedReport = conversation((await pi.waitForRequests("fixer", 3))[2]);
			expect(nestedReport.map(({ text }) => text).join("\n")).toContain("The answer is quartz.");
			const rootReport = conversation((await pi.waitForRequests("main", 2))[1]).find(
				({ role }) => role === "toolResult",
			);
			expect(rootReport?.text).toContain("The explorer found quartz. I'll use it.");
			expect(rootReport?.text).toMatch(/Run usage: \d+ tokens\nSubtree usage: \d+ tokens across 1 run\b/);
		},
	);

	it(
		"uses the root session's pane setting even when the immediate orchestrator is on RPC",
		{
			timeout: piStartsTimeout(3),
		},
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			const delegate = join(pi.agentDir, "delegate.go");
			const finish = join(pi.agentDir, "finish.go");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate to an explorer." } },
				{ text: "done" },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look." }, until: delegate },
				{ text: "delegated" },
			]);
			pi.script("look", [{ text: "Looked.", until: finish }]);
			pi.start(["--", "delegate"]);
			await pi.waitForRequests("lead", 1);
			expect(pi.tmux.hasSession(runPaneSession(runNamed(pi.agentDir, "lead").record.runId, 0))).toBe(false);
			const settings = join(pi.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), subagents: { panes: true } }),
			);
			writeFileSync(delegate, "");
			await pi.waitForRequests("look", 1);
			expect(pi.tmux.hasSession(runPaneSession(runNamed(pi.agentDir, "look").record.runId, 0))).toBe(true);
			writeFileSync(finish, "");
			await pi.waitForRequests("main", 2);
		},
	);

	it("uses the global depth of one even in a trusted project with a higher limit", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		setDepth(pi, 1, 5);
		pi.script("main", [
			{ tool: "subagent", args: { agent: relay, name: "first", task: "Inspect the tools you received." } },
			{ text: "done" },
		]);
		pi.script("first", [{ text: "Inspected." }]);
		pi.start(["--approve", "--", "delegate"]);
		await pi.waitForRequests("main", 2);
		expect(toolNames(pi.requests("first")[0])).not.toContain("subagent");
		expect(definitionOf(runDirOf(pi.agentDir, "first")).depth).toBe(1);
	});

	it("warns about an invalid global depth and permits three levels", { timeout: piStartsTimeout(4) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		setDepth(pi, "three", 1);
		const names = ["main", "first", "second", "third"];
		for (const [index, name] of names.entries()) {
			const child = names[index + 1];
			pi.script(name, [
				...(child
					? [{ tool: "subagent", args: { agent: relay, name: child, task: "Follow the depth limit." } }]
					: []),
				{ text: `${name} done` },
			]);
		}
		const pane = pi.start(["--approve", "--", "delegate"]);
		await waitFor(() =>
			expect(pi.tmux.capture(pane, 200).join("\n")).toContain("subagents.maxDepth must be a positive integer"),
		);
		await pi.waitForRequests("main", 2);
		for (const [depth, name] of names.entries()) {
			if (depth === 0) continue;
			expect(toolNames(pi.requests(name)[0]).includes("subagent")).toBe(depth < 3);
			expect(definitionOf(runDirOf(pi.agentDir, name)).depth).toBe(depth);
		}
	});
});
