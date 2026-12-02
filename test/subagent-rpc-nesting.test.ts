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

function setCapacity(real: RealPi, maxActive: number): void {
	const path = join(real.agentDir, "settings.json");
	const settings = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...settings, subagents: { ...settings.subagents, maxActive } }));
}

describe.skipIf(!hasTmux)("nested runs", () => {
	let real: RealPi | undefined;
	afterEach(async () => {
		await real?.stop();
		real = undefined;
	});

	it.each([false, true])(
		"finishes a nested run at capacity one with background=%s",
		{ timeout: piStartsTimeout(3) },
		async (background) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			setCapacity(pi, 1);
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Ask an explorer." } },
				{ text: "Received the lead's Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Find the answer.", background } },
				...(background ? [{ text: "Waiting for the explorer." }] : []),
				{ text: "The explorer confirmed quartz." },
			]);
			pi.script("look", [{ text: "Found quartz." }]);

			pi.start(["--", "delegate"]);
			await pi.waitForRequests("lead", background ? 2 : 1);
			await pi.waitForRequests("look", 1);
			const lead = (await pi.waitForRequests("lead", background ? 3 : 2)).at(-1);
			const root = (await pi.waitForRequests("main", 2)).at(-1);
			expect(
				lead &&
					conversation(lead)
						.map(({ text }) => text)
						.join("\n"),
			).toContain("Found quartz.");
			expect(root && conversation(root).find(({ role }) => role === "toolResult")?.text).toContain(
				"The explorer confirmed quartz.",
			);
		},
	);

	it(
		"holds a nested Report at capacity and wakes its lead ahead of a queued launch",
		{ timeout: piStartsTimeout(3) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			setCapacity(pi, 2);
			const explorerGate = join(pi.agentDir, "explorer.go");
			const leadGate = join(pi.agentDir, "lead.go");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Ask an explorer." } },
				{ text: "Received the lead's Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Find the answer.", background: true } },
				{ text: "Waiting for the explorer." },
				{ text: "The explorer confirmed quartz.", until: leadGate },
			]);
			pi.script("look", [{ text: "Found quartz.", until: explorerGate }]);

			pi.start(["--", "delegate"]);
			await pi.waitForRequests("lead", 2);
			await pi.waitForRequests("look", 1);
			await waitFor(async () =>
				expect(await pi.client.claimRunNow("occupied", "another-session")).toMatchObject({ granted: true }),
			);
			setCapacity(pi, 1);
			const stop = new AbortController();
			let granted = false;
			const next = pi.client.claimRun("next", "another-session", stop.signal).then((result) => {
				granted = result;
				return result;
			});
			void next.catch(() => {});
			try {
				writeFileSync(explorerGate, "");
				await waitFor(() => expect(runNamed(pi.agentDir, "look").record).toMatchObject({ status: "closed" }));
				await nothingWithin(300);
				expect(pi.requests("lead")).toHaveLength(2);
				expect(granted).toBe(false);

				await pi.client.releaseRun("occupied");
				const [, , lead] = await pi.waitForRequests("lead", 3);
				expect(
					conversation(lead)
						.map(({ text }) => text)
						.join("\n"),
				).toContain("Found quartz.");
				expect(granted).toBe(false);

				writeFileSync(leadGate, "");
				await pi.waitForRequests("main", 2);
				expect(await next).toBe(true);
			} finally {
				stop.abort();
				await pi.client.releaseRun("occupied");
				await pi.client.releaseRun("next");
			}
		},
	);

	it.each(["RPC", "pane"])(
		"holds a %s orchestrator run's Report until its explorer's Report reaches it",
		{ timeout: piStartsTimeout(3) },
		async (kind) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi({ runsInPanes: kind === "pane" });
			real = pi;
			setCapacity(pi, 1);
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
