import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { piPackageRoot } from "../daemon/orchestrator-client.ts";
import { runPaneSession } from "../daemon/run-queue.ts";
import { PANE_ENV } from "../daemon/tmux.ts";
import { runDefinitionPath } from "../ext/subagents/generation-state.ts";
import { relayedRunOutbox } from "../ext/subagents/run-mailbox.ts";
import { readinessMs } from "./helpers/heartbeats.ts";
import {
	conversation,
	FAUX,
	type FauxRequest,
	fixturePiCli,
	hasTmux,
	PI_CLI,
	type RealPi,
	startRealPi,
} from "./helpers/real-pi.ts";
import {
	definitionOf,
	hostedGenerations,
	hostState,
	reportOf,
	runDirOf,
	runNamed,
	storedHost,
} from "./helpers/run-files.ts";
import { piStartsTimeout, whicheverStarted } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const recordOf = (real: RealPi, name: string) => runNamed(real.agentDir, name).record;
const hostOf = (real: RealPi, name: string) => storedHost(runDirOf(real.agentDir, name));

function addSettings(real: RealPi, added: Record<string, unknown>): void {
	const path = join(real.agentDir, "settings.json");
	writeFileSync(path, JSON.stringify({ ...readJson(path), ...added }));
}

const batch = (names: string[], agent: string | typeof writer = "explorer") => ({
	tool: "subagent",
	args: {
		tasks: names.map((name) => ({
			agent,
			name,
			task: `Look, ${name}.`,
			...(typeof agent === "string" ? {} : { paths: [`${name}.txt`] }),
		})),
		background: true,
	},
});

const countHolding = (request: FauxRequest, text: string) =>
	conversation(request).filter((message) => message.text.includes(text)).length;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const RPC_HOST = fileURLToPath(new URL("../ext/subagents/rpc-host.ts", import.meta.url));
const RESOLVE_HOOK = fileURLToPath(new URL("../daemon/pi-resolve-hook.mjs", import.meta.url));
const LINGERER = fileURLToPath(new URL("./fixtures/real-pi/lingerer.ts", import.meta.url));

const alive = (pid: number | undefined) => {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/**
 * An orchestrator pane whose runs are RPC children, which load the faux provider and `extensions`, in a tmux server a
 * session of its own keeps up. Crashing the orchestrator, its only pane, would otherwise end the server, and the pane
 * reopening it could not start.
 */
async function startOrchestrator(extensions: string[] = []): Promise<RealPi> {
	vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, ...extensions].join(":"));
	const real = await startRealPi();
	real.tmux.newSession({ cwd: real.cwd, command: ["sleep", "3600"], args: [] });
	return real;
}

const sessionFileOf = (real: RealPi, pane: string) =>
	waitFor(async () => {
		const file = (await real.rows()).find((row) => row.pane === pane)?.sessionFile;
		expect(file).toBeDefined();
		return file ?? "";
	});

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

function repository(dir: string): void {
	writeFileSync(join(dir, "a.txt"), "one\n");
	for (const args of [
		["init", "-q"],
		["add", "."],
		[
			"-c",
			"user.name=F",
			"-c",
			"user.email=f@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-q",
			"-m",
			"start",
		],
	]) {
		expect(spawnSync("git", args, { cwd: dir }).status).toBe(0);
	}
}

const writer = {
	name: "writer",
	description: "Edits files.",
	instructions: "Make the change asked.",
	tools: ["read", "edit", "write"],
};

const launch = (name: string) => ({
	tool: "subagent",
	args: { agent: "explorer", name, task: `Look, ${name}.`, background: true },
});

describe.skipIf(!hasTmux)("recovering RPC runs", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it(
		"starts new generations with an in-place pi upgrade without restarting the orchestrator",
		{ timeout: 4 * readinessMs },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const root = join(dirname(real.cwd), "upgradeable-pi");
			const cli = fixturePiCli(root, "1.5.2");
			const installedRoot = realpathSync(root);
			const manifest = join(root, "package.json");
			const foreground = (name: string) => ({ tool: "subagent", args: { ...launch(name).args, background: false } });
			const initial = [foreground("worker"), { text: "First turn done." }];
			real.script("main", initial);
			real.script("worker", [{ text: "Before upgrade." }, { text: "After upgrade." }]);
			const pane = real.start(["--", "Delegate before the upgrade."], cli);
			await real.waitForRequests("worker", 1);
			await real.waitForRequests("main", 2);
			await waitFor(() => expect(recordOf(real, "worker").status).toBe("closed"));
			const worker = runDirOf(real.agentDir, "worker");
			expect(definitionOf(worker).pi).toEqual({ root: installedRoot, version: "1.5.2" });

			writeFileSync(manifest, JSON.stringify({ ...readJson(manifest), version: "1.7.0" }));
			real.script("fresh", [{ text: "A new run." }]);
			real.script("main", [
				...initial,
				foreground("fresh"),
				{ tool: "subagent_resume", args: { agent: "worker", task: "Continue after the upgrade." } },
				{ text: "Second turn done." },
			]);
			real.tmux.sendKeys(pane, ["Delegate and resume after the upgrade.", "Enter"]);
			await real.waitForRequests("main", 5);
			expect(definitionOf(runDirOf(real.agentDir, "fresh")).pi).toEqual({ root: installedRoot, version: "1.7.0" });
			await real.waitForRequests("fresh", 1);
			await real.waitForRequests("worker", 2);
			expect(definitionOf(worker, 1).pi).toEqual({ root: installedRoot, version: "1.7.0" });
		},
	);

	it(
		"lets a working run finish after its orchestrator crashed, and tells the reopened orchestrator its Report once",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "worker.go");
			real.script("main", [launch("worker"), { text: "waiting for worker" }, { text: "read the report" }]);
			real.script("worker", [{ text: "Worked.", until: gate }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("worker", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);
			const dir = runDirOf(real.agentDir, "worker");
			const state = storedHost(dir);
			const again = spawnSync(process.execPath, ["--import", RESOLVE_HOOK, RPC_HOST, dir], { timeout: readinessMs });
			expect(again.status).toBe(0);
			expect(storedHost(dir)).toEqual(state);

			crash(real, pane);
			real.start([]);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "worker").exit).toBeDefined());
			expect(reportOf(dir, 1)?.outcome).toEqual({ status: "completed" });
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(2);
			expect(recordOf(real, "worker").status).toBe("running");

			real.start(["--session", sessionFile]);
			const requests = await real.waitForRequests("main", 3);
			expect(countHolding(requests[2], "Worked.")).toBe(1);
			await waitFor(() => expect(recordOf(real, "worker").status).toBe("closed"));
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(3);
			expect(real.requests("worker")).toHaveLength(1);
		},
		4 * readinessMs,
	);

	it(
		"tells the reopened orchestrator once of a blocker its crashed instance held and never took",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "look.go");
			real.script("main", [
				launch("look"),
				{ text: "never answered", until: join(real.cwd, "never") },
				{ text: "noted the blocker" },
				{ text: "read the report" },
			]);
			real.script("look", [
				{ tool: "subagent_message", args: { kind: "blocker", content: "Which directory holds HERON?" } },
				{ text: "Done without HERON.", until: gate },
			]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);
			const { parentSessionId, runId } = recordOf(real, "look");
			const audit = join(real.agentDir, "bluclawd", "subagents", parentSessionId, "messages.jsonl");
			await waitFor(() => expect(existsSync(audit) && readFileSync(audit, "utf8")).toContain(runId));

			crash(real, pane);
			real.start(["--session", sessionFile]);
			const requests = await real.waitForRequests("main", 3);
			expect(countHolding(requests[2], "Which directory holds HERON?")).toBe(1);
			await waitFor(() => expect(relayedRunOutbox(runDirOf(real.agentDir, "look"), 0)).toBe(1));
			writeFileSync(gate, "");
			const reported = await real.waitForRequests("main", 4);
			expect(countHolding(reported[3], "Done without HERON.")).toBe(1);
			expect(countHolding(reported[3], "Which directory holds HERON?")).toBe(1);
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(4);
		},
		4 * readinessMs,
	);

	it(
		"reports a run whose host died while its orchestrator was gone as uncertain, and never starts its work again",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			real.script("main", [launch("worker"), { text: "waiting for worker" }, { text: "noted the loss" }]);
			real.script("worker", [{ text: "Never.", until: join(real.cwd, "never") }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("worker", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);

			crash(real, pane);
			const { hostPid } = hostOf(real, "worker");
			process.kill(-hostPid, "SIGKILL");
			await waitFor(() => expect(() => process.kill(-hostPid, 0)).toThrow());

			real.start(["--session", sessionFile]);
			const requests = await real.waitForRequests("main", 3);
			expect(conversation(requests[2]).at(-1)?.text).toMatch(
				/worker.*ended while its orchestrator's session was gone.*uncertain/s,
			);
			const record = recordOf(real, "worker");
			expect(record.status).toBe("failed");
			expect(record.errorMessage).toMatch(/uncertain.*not started again/s);
			await sleep(2000);
			expect(real.requests("worker")).toHaveLength(1);
			expect(hostedGenerations(runDirOf(real.agentDir, "worker"))).toEqual([0]);
		},
		4 * readinessMs,
	);

	async function crashWithQueuedMember(
		real: RealPi,
		{ cli, agent, panes = false }: { cli?: string; agent?: typeof writer; panes?: boolean } = {},
	) {
		addSettings(real, { subagents: { panes, maxActive: 1 } });
		const names = ["first", "second"];
		const gate = (name: string) => join(real.cwd, `${name}.go`);
		const launchBatch = batch(names, agent);
		real.script("main", [launchBatch, { text: "waiting" }, { text: "noted" }, { text: "noted again" }]);
		for (const name of names) real.script(name, [{ text: `${name} done.`, until: gate(name) }]);
		const pane = real.start(["--", "delegate"], cli);
		const [working] = await waitFor(() => {
			const started = whicheverStarted(real, names);
			expect(started).toHaveLength(1);
			return started;
		});
		const [queued] = names.filter((name) => name !== working);
		await real.waitForRequests("main", 2);
		const sessionFile = await sessionFileOf(real, pane);
		expect(recordOf(real, queued).status).toBe("starting");

		crash(real, pane);
		for (const name of names) writeFileSync(gate(name), "");
		await waitFor(() => expect(hostOf(real, working).exit).toBeDefined());
		await sleep(3000);
		expect(real.requests(queued)).toHaveLength(0);
		expect(hostState(runDirOf(real.agentDir, queued))).toBeUndefined();
		return { sessionFile, working, queued, launchBatch };
	}

	it.each([
		{ wasPane: false, nowInPane: true, panesEnabled: true, kind: "pane" },
		{ wasPane: true, nowInPane: false, panesEnabled: true, kind: "rpc" },
		{ wasPane: true, nowInPane: true, panesEnabled: false, kind: "rpc" },
	])(
		"recovers an unstarted generation as $kind (wasPane=$wasPane, nowInPane=$nowInPane, panesEnabled=$panesEnabled)",
		{ timeout: 4 * readinessMs },
		async ({ wasPane, nowInPane, panesEnabled, kind }) => {
			const real = await startOrchestrator();
			pi = real;
			const { sessionFile, working, queued } = await crashWithQueuedMember(real, { panes: wasPane });
			expect(recordOf(real, queued).kind).toBe(wasPane ? "pane" : "rpc");
			const workingPid = hostOf(real, working).hostPid;
			addSettings(real, { subagents: { panes: panesEnabled, maxActive: 1 } });
			const gate = join(real.cwd, "recovered.go");
			real.script(queued, [{ text: "Recovered.", until: gate }]);
			const args = ["--session", sessionFile];
			const pane = nowInPane
				? real.start(args)
				: real.tmux.newSession({
						cwd: real.cwd,
						command: ["env", "-u", PANE_ENV, "-u", "TMUX", process.execPath, PI_CLI],
						args: ["--model", "faux/faux-1", ...args],
					});
			await real.waitForRequests(queued, 1);
			const record = recordOf(real, queued);
			expect(real.tmux.hasSession(runPaneSession(record.runId, record.generation))).toBe(kind === "pane");
			expect(record.kind).toBe(kind);
			expect(hostOf(real, queued).launch?.pane?.parent).toBe(kind === "pane" ? pane : undefined);
			expect(hostOf(real, working).hostPid).toBe(workingPid);
			expect(recordOf(real, working).kind).toBe(wasPane ? "pane" : "rpc");
			writeFileSync(gate, "");
			await waitFor(() => expect(recordOf(real, queued).status).toBe("closed"));
		},
	);

	it.each(["gone", "unrecorded"])(
		"fails a queued generation whose pi is %s and resumes it with the current pi",
		async (failure) => {
			const real = await startOrchestrator();
			pi = real;
			repository(real.cwd);
			const oldRoot = join(dirname(real.cwd), "old-pi");
			const cli = fixturePiCli(oldRoot, "1.5.2");
			const recordedRoot = piPackageRoot(cli);
			const { sessionFile, queued, launchBatch } = await crashWithQueuedMember(real, { cli, agent: writer });
			const runDir = runDirOf(real.agentDir, queued);
			const originalCwd = recordOf(real, queued).cwd;
			expect(definitionOf(runDir).pi).toEqual({ root: recordedRoot, version: "1.5.2" });
			if (failure === "gone") renameSync(oldRoot, `${oldRoot}-removed`);
			else {
				const definition = runDefinitionPath(runDir, 0);
				writeFileSync(definition, JSON.stringify({ ...readJson(definition), pi: undefined }));
			}
			const pane = real.start(["--session", sessionFile]);
			await waitFor(() =>
				expect(recordOf(real, queued)).toMatchObject({
					status: "failed",
					startFailure: "pi-gone",
					errorMessage: expect.stringContaining(
						failure === "gone" ? "pi 1.5.2 is gone" : "its pi installation was not recorded",
					),
				}),
			);
			expect(real.requests(queued)).toHaveLength(0);

			await real.waitForRequests("main", 3);
			real.script("main", [
				launchBatch,
				{ text: "waiting" },
				{ text: "noted" },
				{ tool: "subagent_resume", args: { agent: queued, task: "Resume with the current pi." } },
				{ text: "waiting" },
				{ text: "noted again" },
			]);
			real.tmux.sendKeys(pane, ["Resume the queued run.", "Enter"]);
			const [request] = await real.waitForRequests(queued, 1);
			expect(conversation(request).at(-1)?.text).toContain("Resume with the current pi.");
			expect(definitionOf(runDir, 1).pi).toEqual({ root: piPackageRoot(PI_CLI), version: request.piVersion });
			expect(recordOf(real, queued).cwd).toBe(originalCwd);
		},
		4 * readinessMs,
	);

	it(
		"pauses a queued batch member while its orchestrator is gone, and starts it once the reopened orchestrator may",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const { sessionFile, working, queued } = await crashWithQueuedMember(real);

			real.start(["--session", sessionFile]);
			await real.waitForRequests(queued, 1);
			await waitFor(() => expect(recordOf(real, queued).status).toBe("closed"));
			await waitFor(() => {
				const last = real.requests("main").at(-1);
				expect(last && countHolding(last, `${working} done.`)).toBe(1);
				expect(last && countHolding(last, `${queued} done.`)).toBe(1);
			});
			expect(real.requests(working)).toHaveLength(1);
		},
		4 * readinessMs,
	);

	it(
		"refuses a queued member the reopened orchestrator may no longer start: it never gets a process or a model call",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const { sessionFile, working, queued } = await crashWithQueuedMember(real);
			addSettings(real, { permissions: { deny: ["Subagent(explorer)"] } });

			real.start(["--session", sessionFile]);
			await waitFor(() => expect(recordOf(real, queued).status).toBe("failed"));
			expect(recordOf(real, queued).errorMessage).toMatch(/did not start.*Subagent\(explorer\)/s);
			await waitFor(() => {
				const last = real.requests("main").at(-1);
				expect(last && countHolding(last, `${working} done.`)).toBe(1);
			});
			await sleep(2000);
			expect(real.requests(queued)).toHaveLength(0);
			expect(hostState(runDirOf(real.agentDir, queued))).toBeUndefined();
		},
		4 * readinessMs,
	);

	it(
		"keeps a run working across a reload of its orchestrator, which relays nothing twice and is woken by its Report once",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "look.go");
			real.script("main", [
				launch("look"),
				{ text: "waiting for look" },
				{ text: "noted the finding" },
				{ text: "read the report" },
			]);
			real.script("look", [
				{ tool: "subagent_message", args: { kind: "finding", content: "Found HERON." } },
				{ text: "Done after the reload.", until: gate },
			]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("main", 3);

			real.tmux.sendKeys(pane, ["/reload", "Enter"]);
			await waitFor(() => expect(real.tmux.capture(pane, 50).join("\n")).toMatch(/Reloaded/i));
			expect(recordOf(real, "look").status).toBe("running");
			writeFileSync(gate, "");
			const requests = await real.waitForRequests("main", 4);
			expect(countHolding(requests[3], "Done after the reload.")).toBe(1);
			expect(countHolding(requests[3], "Found HERON.")).toBe(1);
			await waitFor(() => expect(recordOf(real, "look").status).toBe("closed"));
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(4);
			expect(real.requests("look")).toHaveLength(2);
		},
		4 * readinessMs,
	);

	it(
		"keeps a stop requested before its orchestrator crashed: the reopened orchestrator ends the run cancelled, never restarted",
		async () => {
			const real = await startOrchestrator([LINGERER]);
			pi = real;
			real.script("main", [
				launch("work"),
				{ text: "waiting for work" },
				{ tool: "subagent_stop", args: { agent: "work" } },
				{ text: "never answered" },
			]);
			real.script("work", [{ text: "Never.", until: join(real.cwd, "never") }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("work", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);
			const lingerer = Number(readFileSync(join(real.cwd, "lingerer.pid"), "utf8"));
			const { hostPid } = hostOf(real, "work");

			process.kill(hostPid, "SIGSTOP");
			try {
				real.tmux.sendKeys(pane, ["stop work", "Enter"]);
				await waitFor(() => expect(recordOf(real, "work").status).toBe("stopping"));
				crash(real, pane);
				expect(alive(lingerer)).toBe(true);
			} finally {
				process.kill(hostPid, "SIGCONT");
			}

			real.start(["--session", sessionFile]);
			await waitFor(() =>
				expect(recordOf(real, "work")).toMatchObject({ status: "cancelled", stopSource: "model" }),
			);
			expect(alive(lingerer)).toBe(false);
			await sleep(1000);
			expect(real.requests("work")).toHaveLength(1);
			expect(hostedGenerations(runDirOf(real.agentDir, "work"))).toEqual([0]);
		},
		4 * readinessMs,
	);

	it(
		"holds a working run's slot in the daemon started after its daemon ended: a run launched then waits its turn",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			addSettings(real, { subagents: { panes: false, maxActive: 1 } });
			const gate = join(real.cwd, "first.go");
			real.script("main", [
				launch("first"),
				{ text: "waiting for first" },
				launch("second"),
				{ text: "waiting for both" },
				{ text: "noted one" },
				{ text: "noted the other" },
			]);
			real.script("first", [{ text: "First done.", until: gate }]);
			real.script("second", [{ text: "Second done." }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("first", 1);
			await real.waitForRequests("main", 2);

			await real.client.shutdownDaemon();
			await waitFor(async () => expect(await real.client.isRunning()).toBe(false));
			real.tmux.sendKeys(pane, ["launch second", "Enter"]);
			await real.waitForRequests("main", 4);
			await sleep(3000);
			expect(real.requests("second")).toHaveLength(0);
			expect(recordOf(real, "second").status).toBe("starting");

			writeFileSync(gate, "");
			await real.waitForRequests("second", 1);
			await waitFor(() => expect(recordOf(real, "second").status).toBe("closed"));
		},
		4 * readinessMs,
	);

	it(
		"pauses a chain's later steps while its orchestrator is gone, and goes on with them once it is reopened",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "a.go");
			real.script("main", [
				{
					tool: "subagent",
					args: {
						chain: [
							{ agent: "explorer", name: "a", task: "Look first." },
							{ agent: "explorer", name: "b", task: "Look next." },
							{ resume: "a", task: "Look again." },
						],
						background: true,
					},
				},
				{ text: "waiting for the chain" },
				{ text: "read the chain" },
			]);
			real.script("a", [{ text: "A done.", until: gate }, { text: "A again." }]);
			real.script("b", [{ text: "B done." }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("a", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);

			crash(real, pane);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "a").exit).toBeDefined());
			await sleep(3000);
			expect(real.requests("b")).toHaveLength(0);

			real.start(["--session", sessionFile]);
			const [b] = await real.waitForRequests("b", 1);
			expect(countHolding(b, "A done.")).toBe(1);
			const a = await real.waitForRequests("a", 2);
			expect(countHolding(a[1], "B done.")).toBe(1);
			const main = await real.waitForRequests("main", 3);
			expect(conversation(main[2]).at(-1)?.text).toMatch(/Chain chain_\w+: 3 steps, all completed\./);
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(3);
			expect(real.requests("b")).toHaveLength(1);
		},
		piStartsTimeout(4),
	);

	it(
		"tells the reopened orchestrator of a batch member that ended before the crash, its Report taken by a batch that never settled",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "second.go");
			real.script("main", [
				batch(["first", "second"]),
				{ text: "waiting" },
				{ text: "noted" },
				{ text: "noted again" },
			]);
			real.script("first", [{ text: "First done." }]);
			real.script("second", [{ text: "Second done.", until: gate }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("second", 1);
			await waitFor(() => expect(recordOf(real, "first").status).toBe("closed"));
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);

			crash(real, pane);
			real.start(["--session", sessionFile]);
			writeFileSync(gate, "");
			await waitFor(() => expect(recordOf(real, "second").status).toBe("closed"));
			await waitFor(() => {
				const last = real.requests("main").at(-1);
				expect(last && countHolding(last, "First done.")).toBe(1);
				expect(last && countHolding(last, "Second done.")).toBe(1);
			});
			await sleep(2000);
			const last = real.requests("main").at(-1);
			expect(last && countHolding(last, "First done.")).toBe(1);
			expect(real.requests("first")).toHaveLength(1);
		},
		4 * readinessMs,
	);

	it(
		"goes on with a chain whose step was working when its orchestrator crashed, admitting the next step once reopened",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "b.go");
			real.script("main", [
				{
					tool: "subagent",
					args: {
						chain: [
							{ agent: "explorer", name: "a", task: "Look first." },
							{ agent: "explorer", name: "b", task: "Look next." },
							{ resume: "a", task: "Look again." },
						],
						background: true,
					},
				},
				{ text: "waiting for the chain" },
				{ text: "read the chain" },
			]);
			real.script("a", [{ text: "A done." }, { text: "A again." }]);
			real.script("b", [{ text: "B done.", until: gate }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("b", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);

			crash(real, pane);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "b").exit).toBeDefined());
			await sleep(3000);
			expect(real.requests("a")).toHaveLength(1);

			real.start(["--session", sessionFile]);
			const a = await real.waitForRequests("a", 2);
			expect(countHolding(a[1], "B done.")).toBe(1);
			const main = await real.waitForRequests("main", 3);
			const aggregate = conversation(main[2]).at(-1)?.text ?? "";
			expect(aggregate).toMatch(/Chain chain_\w+: 3 steps, all completed\./);
			expect(aggregate).toContain("A again.");
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(3);
			expect(real.requests("b")).toHaveLength(1);
		},
		piStartsTimeout(4),
	);

	it(
		"gives a chain taken over after a step that edits completed the checks of every step, as one never taken over",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			repository(real.cwd);
			const gate = join(real.cwd, "..", "b.go");
			real.script("main", [
				{
					tool: "subagent",
					args: {
						chain: [
							{ agent: writer, name: "a", task: "Write new.txt." },
							{ agent: "explorer", name: "b", task: "Look next." },
							{ agent: "explorer", name: "c", task: "Look last." },
						],
						background: true,
					},
				},
				{ text: "waiting for the chain" },
				{ text: "read the chain" },
			]);
			real.script("a", [{ tool: "write", args: { path: "new.txt", content: "v1\n" } }, { text: "Wrote v1." }]);
			real.script("b", [{ text: "B done.", until: gate }]);
			real.script("c", [{ text: "C done." }]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("b", 1);
			await real.waitForRequests("main", 2);
			const sessionFile = await sessionFileOf(real, pane);

			crash(real, pane);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "b").exit).toBeDefined());

			real.start(["--session", sessionFile]);
			const [c] = await real.waitForRequests("c", 1);
			expect(countHolding(c, "B done.")).toBe(1);
			expect(conversation(c)[0].text).toMatch(/Changes since its baseline: .*A new\.txt/);
			const main = await real.waitForRequests("main", 3);
			const aggregate = conversation(main[2]).at(-1)?.text ?? "";
			expect(aggregate).toMatch(/Chain chain_\w+: 3 steps, all completed\./);
			expect(aggregate).toMatch(/### chain\[0\] "a" \(sub_[\w-]+\): completed\nChecks: [^\n]+\nWrote v1\./);
			expect(aggregate).toMatch(/### chain\[1\] "b" \(sub_[\w-]+\): completed\nChecks: [^\n]+\nB done\./);
			expect(aggregate).toMatch(/### chain\[2\] "c" \(sub_[\w-]+\): completed\nChecks: [^\n]+\nC done\./);
			await sleep(2000);
			expect(real.requests("main")).toHaveLength(3);
			expect(real.requests("c")).toHaveLength(1);
		},
		piStartsTimeout(4),
	);

	it(
		"releases the chain's worktree once a plain Resume of its step taken over ends unchanged, as one not taken over",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			repository(real.cwd);
			const gate = join(real.cwd, "..", "b.go");
			real.script("main", [
				{
					tool: "subagent",
					args: {
						chain: ["a", "b"].map((name) => ({ agent: writer, name, task: "Do the step." })),
					},
				},
				{ text: "read the chain" },
				{ tool: "subagent_resume", args: { agent: "b", task: "Look again." } },
				{ text: "waiting" },
				{ text: "noted" },
			]);
			real.script("a", [{ text: "Nothing to change." }]);
			real.script("b", [{ text: "Nothing to change." }, { text: "Still nothing.", until: gate }]);
			const pane = real.start(["--", "delegate"]);
			const settled = await real.waitForRequests("main", 2);
			const root = /^Workspace: (.+?), removed: it held no change/m.exec(
				conversation(settled[1])
					.map(({ text }) => text)
					.join("\n"),
			)?.[1];
			expect(root).toBeDefined();
			const sessionFile = await sessionFileOf(real, pane);
			real.tmux.sendKeys(pane, ["resume b", "Enter"]);
			await real.waitForRequests("b", 2);
			await real.waitForRequests("main", 4);
			expect(existsSync(root ?? "")).toBe(true);

			crash(real, pane);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "b").exit).toBeDefined());

			real.start(["--session", sessionFile]);
			const main = await real.waitForRequests("main", 5);
			const report = conversation(main[4]).at(-1)?.text ?? "";
			expect(report).toContain("Still nothing.");
			expect(report).toContain(
				`Workspace: ${root}, removed: it held no change since its baseline, from which a Resume makes it again.`,
			);
			expect(report).not.toContain("Integration:");
			expect(existsSync(root ?? "")).toBe(false);
			expect(existsSync(join(runDirOf(real.agentDir, "b"), "workspace-removed.json"))).toBe(false);
		},
		piStartsTimeout(4),
	);

	it(
		"ends a plain Resume of a completed chain's step taken over as one not taken over, offering to integrate the chain",
		async () => {
			const real = await startOrchestrator();
			pi = real;
			repository(real.cwd);
			const gate = join(real.cwd, "..", "b.go");
			real.script("main", [
				{
					tool: "subagent",
					args: {
						chain: [
							{ agent: writer, name: "a", task: "Write new.txt." },
							{ agent: writer, name: "b", task: "Look next." },
						],
					},
				},
				{ text: "read the chain" },
				{ tool: "subagent_resume", args: { agent: "b", task: "Look again." } },
				{ text: "waiting" },
				{ text: "noted" },
			]);
			real.script("a", [{ tool: "write", args: { path: "new.txt", content: "v1\n" } }, { text: "Wrote v1." }]);
			real.script("b", [{ text: "B done." }, { text: "Looked again.", until: gate }]);
			const pane = real.start(["--", "delegate"]);
			const settled = await real.waitForRequests("main", 2);
			const chain = /Chain (chain_\w+): 2 steps, all completed\./.exec(
				conversation(settled[1])
					.map(({ text }) => text)
					.join("\n"),
			)?.[1];
			expect(chain).toBeDefined();
			const sessionFile = await sessionFileOf(real, pane);
			real.tmux.sendKeys(pane, ["resume b", "Enter"]);
			await real.waitForRequests("b", 2);
			await real.waitForRequests("main", 4);

			crash(real, pane);
			writeFileSync(gate, "");
			await waitFor(() => expect(hostOf(real, "b").exit).toBeDefined());

			real.start(["--session", sessionFile]);
			const main = await real.waitForRequests("main", 5);
			const report = conversation(main[4]).at(-1)?.text ?? "";
			expect(report).toContain("Looked again.");
			expect(report).toMatch(/^Changes since its baseline: A new\.txt$/m);
			expect(report).toContain(
				`\nIntegration: once you have reviewed its changes, subagent_integrate "${chain}" applies its chain's changes to your checkout.\n`,
			);
		},
		piStartsTimeout(4),
	);
});
