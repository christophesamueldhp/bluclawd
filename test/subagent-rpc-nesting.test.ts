import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processAlive } from "../daemon/processes.ts";
import { runPaneSession, runQueueKey } from "../daemon/run-queue.ts";
import {
	conversation,
	DEFAULT_EXTENSIONS,
	FAUX,
	hasTmux,
	PI_CLI,
	type RealPi,
	startRealPi,
	toolNames,
} from "./helpers/real-pi.ts";
import { definitionOf, runDirOf, runNamed, storedHost } from "./helpers/run-files.ts";
import { nothingWithin, piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const relay = {
	name: "relay",
	description: "Delegates research.",
	instructions: "Ask another run to research.",
	tools: ["subagent", "read", "grep", "find", "ls"],
};
const APPROVAL_GATE = fileURLToPath(new URL("./fixtures/real-pi/approval-gate.ts", import.meta.url));

function startRepository(cwd: string): void {
	execFileSync("git", ["init", "-q"], { cwd });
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
		{ cwd },
	);
}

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

async function waitForQueuedRun(pi: RealPi, name: string): Promise<void> {
	await waitFor(async () => {
		const { record } = runNamed(pi.agentDir, name);
		const key = runQueueKey(record.runId, record.generation);
		expect(await pi.client.claimRunNow(key, record.parentSessionId)).toMatchObject({
			granted: false,
			claimed: true,
			active: 1,
			capacity: 1,
		});
	});
}

describe.skipIf(!hasTmux)("nested runs", () => {
	let real: RealPi | undefined;
	afterEach(async () => {
		await real?.stop();
		real = undefined;
	});

	it("refuses overlapping writer declarations in a nested Batch", { timeout: piStartsTimeout(2) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		startRepository(pi.cwd);
		const writer = { ...relay, tools: [...relay.tools, "write"] };
		pi.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "lead", task: "Delegate edits." } },
			{ text: "Received the Report." },
		]);
		pi.script("lead", [
			{
				tool: "subagent",
				args: {
					tasks: [
						{ agent: writer, name: "folder", task: "Edit the folder.", paths: ["src"] },
						{ agent: writer, name: "entry", task: "Edit a file.", paths: ["src/entry.txt"] },
					],
				},
				expectError: true,
			},
			{ text: "Read the Admission result." },
		]);
		for (const name of ["folder", "entry"]) pi.script(name, [{ text: "Started." }]);

		pi.start(["--", "delegate"]);
		const [, answered] = await pi.waitForRequests("lead", 2);
		const refusal = conversation(answered).find(({ role }) => role === "toolResult")?.text;
		expect(refusal).toMatch(/"entry".*"src\/entry\.txt" overlaps tasks\[0\] \("folder"\).*"src"/);
		await pi.waitForRequests("main", 2);
		for (const name of ["folder", "entry"]) expect(pi.requests(name)).toHaveLength(0);
	});

	it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
		"names unconfined nested runs when the root turns on the sandbox",
		{ timeout: piStartsTimeout(3) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi({ extensions: [...DEFAULT_EXTENSIONS, "sandbox"] });
			real = pi;
			const gate = join(pi.agentDir, "nested.go");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate.", background: true } },
				{ text: "Root is idle." },
				{ text: "Received the Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "nested", task: "Look around." } },
				{ text: "Done." },
			]);
			pi.script("nested", [{ text: "Looked.", until: gate }]);
			const root = pi.start(["--", "delegate"]);
			await pi.waitForRequests("nested", 1);
			const screen = () => pi.tmux.capture(root, 100).join("\n");
			await waitFor(() => expect(screen()).toContain("Root is idle."));
			pi.tmux.sendKeys(root, ["/sandbox on", "Enter"]);
			await waitFor(() =>
				expect(screen()).toMatch(/Runs admitted with the sandbox off keep their current policy:[^.]*\bnested\b/s),
			);
			writeFileSync(gate, "");
			await pi.waitForRequests("main", 3);
		},
	);

	it(
		"relays ordinary extension choices and confirmations from a nested RPC run",
		{ timeout: piStartsTimeout(3) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, APPROVAL_GATE].join(":"));
			const pi = await startRealPi();
			real = pi;
			writeFileSync(join(pi.cwd, "first.native-choice"), "Quartz.");
			writeFileSync(join(pi.cwd, "second.native-confirm"), "Amber.");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate." } },
				{ text: "Received the Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "reader", task: "Read both files." } },
				{ text: "The reader finished." },
			]);
			pi.script("reader", [
				{ tool: "read", args: { path: "first.native-choice" } },
				{ tool: "read", args: { path: "second.native-confirm" } },
				{ text: "Read both files." },
			]);
			const root = pi.start(["--", "delegate"]);
			await pi.waitForRequests("reader", 1);
			const screen = () => pi.tmux.capture(root, 100).join("\n");
			for (const title of ["Choose whether to read", "Confirm this read"]) {
				await waitFor(() => expect(screen()).toContain(title));
				expect(screen()).toContain("reader ← lead ← you");
				pi.tmux.sendKeys(root, ["Enter"]);
			}
			const [, , read] = await pi.waitForRequests("reader", 3);
			expect(
				conversation(read)
					.filter(({ role }) => role === "toolResult")
					.map(({ text }) => text),
			).toEqual(["Quartz.", "Amber."]);
			await pi.waitForRequests("main", 2);
		},
	);

	it(
		"relays typed input from a nested RPC run and removes the relay files",
		{ timeout: piStartsTimeout(3) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, APPROVAL_GATE].join(":"));
			const pi = await startRealPi();
			real = pi;
			writeFileSync(join(pi.cwd, "first.native-input"), "Read after input.");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate." } },
				{ text: "Received the Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "reader", task: "Read the file." } },
				{ text: "The reader finished." },
			]);
			pi.script("reader", [{ tool: "read", args: { path: "first.native-input" } }, { text: "Finished." }]);
			const root = pi.start(["--", "delegate"]);
			await pi.waitForRequests("reader", 1);
			await waitFor(() => {
				const screen = pi.tmux.capture(root, 100).join("\n");
				expect(screen).toContain("reader ← lead ← you");
				expect(screen).toContain("Type the read code");
			});
			pi.tmux.sendKeys(root, ["quartz", "Enter"]);
			const [, result] = await pi.waitForRequests("reader", 2);
			expect(conversation(result).find(({ role }) => role === "toolResult")?.text).toBe("Read after input.");
			for (const name of ["reader", "lead"]) {
				const files = readdirSync(join(runDirOf(pi.agentDir, name), "approvals", "0"));
				expect(files.filter((file) => /\.(json|answer)(\.|$)/.test(file))).toEqual([]);
			}
		},
	);

	it("keeps a print session alive until a queued run can return its Report", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		setCapacity(pi, 1);
		expect(await pi.client.claimRunNow("occupied", "another-session")).toMatchObject({ granted: true });
		pi.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Find the answer." } },
			{ text: "Received the Report." },
		]);
		pi.script("look", [{ text: "Found quartz." }]);
		const stop = new AbortController();
		const printed = promisify(execFile)(
			process.execPath,
			[PI_CLI, "--model", "faux/faux-1", "-p", "--", "delegate"],
			{
				cwd: pi.cwd,
				signal: stop.signal,
			},
		);
		printed.child.stdin?.end();
		void printed.catch(() => {});
		try {
			await waitForQueuedRun(pi, "look");
			const beforeRelease = await Promise.race([printed.then(({ stdout }) => ({ stdout })), nothingWithin(1000)]);
			expect(beforeRelease, "pi exited before the daemon granted a slot").toBeUndefined();
			expect(pi.requests("look")).toHaveLength(0);

			await pi.client.releaseRun("occupied");
			const [, reply] = await pi.waitForRequests("main", 2);
			expect(conversation(reply).find(({ role }) => role === "toolResult")?.text).toContain("Found quartz.");
			expect((await printed).stdout).toContain("Received the Report.");
		} finally {
			stop.abort();
			await printed.catch(() => {});
			await pi.client.releaseRun("occupied");
		}
	});

	it("quits an interactive session while its run claim is queued", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		setCapacity(pi, 1);
		expect(await pi.client.claimRunNow("occupied", "another-session")).toMatchObject({ granted: true });
		pi.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look.", background: true } },
			{ text: "Waiting for the queued run." },
		]);
		const pane = pi.start(["--", "delegate"]);
		await waitForQueuedRun(pi, "look");
		await waitFor(() => expect(pi.tmux.capture(pane, 80).join("\n")).toContain("Waiting for the queued run."));
		pi.tmux.sendKeys(pane, ["/quit", "Enter"]);
		await waitFor(() => expect(pi.tmux.hasSession(pane)).toBe(false), { timeout: 5_000 });
		expect(runNamed(pi.agentDir, "look").record.status).toBe("cancelled");
		expect(pi.requests("look")).toHaveLength(0);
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
			startRepository(pi.cwd);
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

	it("keeps nested runs on RPC when the user's session is in print mode in agent view's tmux", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi({ runsInPanes: true });
		real = pi;
		const finish = join(pi.agentDir, "finish.go");
		pi.script("main", [
			{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate to an explorer." } },
			{ text: "done" },
		]);
		pi.script("lead", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look." } },
			{ text: "delegated" },
		]);
		pi.script("look", [{ text: "Looked.", until: finish }]);
		pi.start(["-p", "--", "delegate"]);
		await pi.waitForRequests("look", 1);
		const { record } = runNamed(pi.agentDir, "look");
		expect(pi.tmux.hasSession(runPaneSession(record.runId, record.generation))).toBe(false);
		writeFileSync(finish, "");
		await pi.waitForRequests("main", 2);
	});

	it.each(["pi", "host"])(
		"stops a nested run before reporting its orchestrator run's %s crash",
		{ timeout: piStartsTimeout(3) },
		async (kind) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			pi.script("main", [
				{
					tool: "subagent",
					args: { agent: relay, name: "lead", task: "Delegate." },
					expectError: kind === "host" ? true : undefined,
				},
				{ text: "Received the Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look around.", background: true } },
				{ text: "Waiting for the explorer." },
			]);
			pi.script("look", [{ text: "Still working.", until: join(pi.agentDir, "look.go") }]);
			pi.start(["--", "delegate"]);
			await pi.waitForRequests("look", 1);
			const lead = storedHost(runDirOf(pi.agentDir, "lead"));
			const look = storedHost(runDirOf(pi.agentDir, "look"));
			if (!lead.childPid || !look.childPid) throw new Error("The scripted runs have no pi process.");
			process.kill(kind === "pi" ? lead.childPid : lead.hostPid, "SIGKILL");
			const report = conversation((await pi.waitForRequests("main", 2))[1]).find(
				({ role }) => role === "toolResult",
			);
			expect(report?.text).toContain(kind === "pi" ? "SIGKILL" : "host ended");
			expect(report?.isError).toBe(kind === "host" ? true : undefined);
			expect(processAlive(look.childPid)).toBe(false);
		},
	);

	it(
		"lists and resumes a nested run after its orchestrator run resumes",
		{ timeout: piStartsTimeout(5) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			writeFileSync(join(pi.cwd, "quartz.txt"), "quartz\n");
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate." } },
				{ tool: "subagent_resume", args: { agent: "lead", task: "Continue your explorer's work." } },
				{ text: "Resumed the lead." },
				{ text: "Received the lead's Report." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Inspect quartz.", background: true } },
				{ text: "Waiting for the explorer." },
				{ tool: "subagent_resume", args: { agent: "look", task: "Continue inspecting quartz." } },
				{ text: "Waiting for the explorer again." },
				{ text: "The explorer resumed and inspected quartz." },
			]);
			pi.script("look", [
				{ tool: "read", args: { path: "quartz.txt" } },
				{ text: "Still working.", until: join(pi.agentDir, "look.go") },
				{ text: "Quartz inspected." },
			]);
			pi.start(["--", "delegate"]);
			await pi.waitForRequests("look", 2);
			await pi.waitForRequests("lead", 2);
			const { childPid } = storedHost(runDirOf(pi.agentDir, "lead"));
			if (!childPid) throw new Error("The lead has no pi process.");
			process.kill(childPid, "SIGKILL");
			const resumed = (await pi.waitForRequests("lead", 3))[2];
			expect(JSON.stringify(resumed.messages)).toContain("Stopped nested runs you can resume");
			expect(JSON.stringify(resumed.messages)).toContain("look");
			const explorer = conversation((await pi.waitForRequests("look", 3))[2]);
			expect(explorer.map(({ text }) => text).join("\n")).toContain("Inspect quartz.");
			const report = conversation((await pi.waitForRequests("main", 4))[3]);
			expect(report.map(({ text }) => text).join("\n")).toContain("The explorer resumed and inspected quartz.");
		},
	);

	it("asks before cleaning changed nested workspaces", { timeout: piStartsTimeout(3) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		startRepository(pi.cwd);
		const lead = { ...relay, tools: [...relay.tools, "write"] };
		const writer = {
			name: "writer",
			description: "Writes.",
			instructions: "Write to your workspace.",
			tools: ["write"],
		};
		pi.script("main", [
			{ tool: "subagent", args: { agent: lead, name: "lead", task: "Make a nested workspace change." } },
			{ text: "Received the Report." },
		]);
		pi.script("lead", [
			{ tool: "subagent", args: { agent: writer, name: "write", task: "Write nested.txt." } },
			{ text: "The nested run made a change." },
		]);
		pi.script("write", [
			{ tool: "write", args: { path: "nested.txt", content: "kept\n" } },
			{ text: "Wrote nested.txt." },
		]);
		const pane = pi.start(["--", "delegate"]);
		await pi.waitForRequests("lead", 1);
		await pi.waitForRequests("write", 2);
		await pi.waitForRequests("main", 2);
		const dir = runDirOf(pi.agentDir, "write");
		const workspace = definitionOf(dir).workspace?.root;
		const transcript = storedHost(dir).sessionFile;
		if (!workspace || !transcript) throw new Error("The writer saved no workspace or transcript.");
		expect(readFileSync(join(workspace, "nested.txt"), "utf8")).toBe("kept\n");
		const screen = () => pi.tmux.capture(pane, 100).join("\n").replace(/\s+/g, " ");
		pi.tmux.sendKeys(pane, ["/clean-workspace lead", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Remove changed nested workspaces?"));
		expect(screen()).toContain("nested.txt");
		pi.tmux.sendKeys(pane, ["Escape"]);
		await waitFor(() => expect(screen()).toContain("Workspace cleanup cancelled"));
		expect(existsSync(workspace)).toBe(true);
		pi.tmux.sendKeys(pane, ["/clean-workspace lead", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Remove changed nested workspaces?"));
		pi.tmux.sendKeys(pane, ["Enter"]);
		await waitFor(() => expect(existsSync(workspace)).toBe(false));
		expect(readFileSync(transcript, "utf8")).toContain("Wrote nested.txt.");
	});

	it.each(["lead", "all"])(
		"stops nested work before returning from Stop %s",
		{ timeout: piStartsTimeout(3) },
		async (target) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const pi = await startRealPi();
			real = pi;
			pi.script("main", [
				{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate.", background: true } },
				{ text: "Waiting for the lead." },
				{ tool: "subagent_stop", args: { agent: target } },
				{ text: "Stopped the work." },
			]);
			pi.script("lead", [
				{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look around." }, expectError: true },
				{ text: "Received the Report." },
			]);
			pi.script("look", [{ text: "Still working.", until: join(pi.agentDir, "look.go") }]);
			const pane = pi.start(["--", "delegate"]);
			await pi.waitForRequests("look", 1);
			const { childPid } = storedHost(runDirOf(pi.agentDir, "look"));
			if (!childPid) throw new Error("The explorer has no pi process.");
			pi.tmux.sendKeys(pane, ["Stop the work", "Enter"]);
			const request = (await pi.waitForRequests("main", 4))[3];
			const report = conversation(request).find(({ toolName }) => toolName === "subagent_stop");
			expect(report?.text).toContain('Stopped "lead"');
			expect(processAlive(childPid)).toBe(false);
		},
	);

	it("takes over the working tree after a crash of the user's session", { timeout: piStartsTimeout(4) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const pi = await startRealPi();
		real = pi;
		pi.tmux.newSession({ cwd: pi.cwd, command: ["sleep", "3600"], args: [] });
		const gate = join(pi.agentDir, "look.go");
		pi.script("main", [
			{ tool: "subagent", args: { agent: relay, name: "lead", task: "Delegate." } },
			{ text: "Received the lead's Report." },
		]);
		pi.script("lead", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look around." } },
			{ text: "The nested run finished its work." },
		]);
		pi.script("look", [{ text: "The answer is quartz.", until: gate }]);
		const pane = pi.start(["--", "delegate"]);
		await pi.waitForRequests("look", 1);
		const sessionFile = await waitFor(async () => {
			const path = (await pi.rows()).find((row) => row.pane === pane)?.sessionFile;
			if (path) return path;
			throw new Error("The user's session was not listed.");
		});
		const pid = Number(
			execFileSync("tmux", ["-S", pi.tmux.socket, "display-message", "-p", "-t", `=${pane}:`, "#{pane_pid}"], {
				encoding: "utf8",
			}),
		);
		if (!(pid > 0)) throw new Error("The user's pane has no pi process.");
		process.kill(pid, "SIGKILL");
		const reopened = pi.start(["--session", sessionFile]);
		await waitFor(async () =>
			expect((await pi.rows()).find((row) => row.pane === reopened)?.sessionFile).toBe(sessionFile),
		);
		writeFileSync(gate, "");
		const report = conversation((await pi.waitForRequests("main", 2))[1]);
		expect(report.map(({ text }) => text).join("\n")).toContain("The nested run finished its work.");
		expect(pi.requests("look")).toHaveLength(1);
	});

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
