import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processAlive } from "../daemon/processes.ts";
import { runPaneSession } from "../daemon/run-queue.ts";
import { descendantCommand, leavingBehind, readHeartbeats, readinessMs } from "./helpers/heartbeats.ts";
import {
	conversation,
	DEFAULT_EXTENSIONS,
	FAUX,
	type FauxRequest,
	type FauxStep,
	hasTmux,
	type RealPi,
	startRealPi,
	toolNames,
} from "./helpers/real-pi.ts";
import { runDirOf, runNamed, storedHost } from "./helpers/run-files.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const contained = process.platform === "darwin" || process.platform === "linux";
const DETACHED_LINGERER = fileURLToPath(new URL("./fixtures/real-pi/detached-lingerer.ts", import.meta.url));
const LATE_DETACHED_LINGERER = fileURLToPath(new URL("./fixtures/real-pi/late-detached-lingerer.ts", import.meta.url));
const SLOW_PROCESS_SAMPLING = new URL("./fixtures/real-pi/slow-process-sampling.mjs", import.meta.url).href;
const NO_PROCESS_TABLE = fileURLToPath(new URL("./fixtures/real-pi/no-process-table.ts", import.meta.url));

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const recordOf = (real: RealPi, name: string) => runNamed(real.agentDir, name).record;
const worktreeOf = (real: RealPi, name: string) =>
	join(realpathSync(real.agentDir), "bluclawd", "worktrees", recordOf(real, name).runId);

const toolResults = (request: FauxRequest) =>
	conversation(request)
		.filter((message) => message.role === "toolResult")
		.map((message) => message.text);

const unwrapped = (real: RealPi, pane: string) => real.tmux.capture(pane, 80).join("").replace(/\s+/g, "");
const squeezed = (text: string) => text.replace(/\s+/g, "");

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync(
		"git",
		["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

async function quietAfterBeats(path: string): Promise<{ started: boolean; quiet: boolean }> {
	const before = readHeartbeats(path).length;
	await new Promise((resolve) => setTimeout(resolve, 300));
	return { started: before > 0, quiet: readHeartbeats(path).length === before };
}

async function startOrchestrator(options?: Parameters<typeof startRealPi>[0]): Promise<RealPi> {
	vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
	const real = await startRealPi({ extensions: [...DEFAULT_EXTENSIONS, "sandbox"], ...options });
	const settings = join(real.agentDir, "settings.json");
	writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: true } }));
	writeFileSync(join(real.cwd, "a.txt"), "one\n");
	git(real.cwd, "init", "-q");
	git(real.cwd, "add", ".");
	git(real.cwd, "commit", "-q", "-m", "start");
	return real;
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

const escaping = (path: string, identity: string) =>
	`env -i PATH=/usr/bin:/bin ${descendantCommand("double-fork", path, identity, 4 * readinessMs)}`;

describe.skipIf(!hasTmux || !contained)("a run's shell on pi's RPC", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it.each([
		{ kind: "RPC", runsInPanes: false },
		{ kind: "pane", runsInPanes: true },
	])(
		"keeps the $kind run's extension helper through a command and ends it with the generation",
		async ({ runsInPanes }) => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, DETACHED_LINGERER].join(":"));
			const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"], runsInPanes });
			pi = real;
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: false } }));
			git(real.cwd, "init", "-q");
			git(real.cwd, "commit", "--allow-empty", "-qm", "fixture");
			real.script("main", [
				{ tool: "subagent", args: { agent: "general-purpose", name: "worker", task: "Check the helper." } },
				{ text: "Done." },
			]);
			real.script("worker", [
				{ tool: "bash", args: { command: "echo first" } },
				{ tool: "bash", args: { command: 'kill -0 "$(cat lingerer.pid)" && echo alive' } },
				{ text: "Finished." },
			]);
			real.start(["--", "delegate"]);
			const pid = await waitFor(() => {
				const path = join(worktreeOf(real, "worker"), "lingerer.pid");
				const written = existsSync(path) ? Number(readFileSync(path, "utf8")) : NaN;
				expect(written).toBeGreaterThan(1);
				return written;
			});
			try {
				const main = await real.waitForRequests("main", 2);
				expect(toolResults(real.requests("worker")[2])).toEqual(["first\n", "alive\n"]);
				expect(toolResults(main[1]).at(-1)).toContain("Outcome: completed");
				expect(processAlive(pid)).toBe(false);
			} finally {
				if (processAlive(pid)) process.kill(pid, "SIGKILL");
			}
		},
	);

	it.each([
		["ends a detached helper started in a short pane run's final turn", false],
		["reports cleanup uncertainty when a pane host misses the capture deadline", true],
	])("%s", async (_scenario, lateCapture) => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, LATE_DETACHED_LINGERER].join(":"));
		const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"], runsInPanes: true });
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: false } }));
		git(real.cwd, "init", "-q");
		git(real.cwd, "commit", "--allow-empty", "-qm", "fixture");
		const launch = join(real.agentDir, "launch-worker");
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: "general-purpose", name: "worker", task: "Write a short Report." },
				until: launch,
			},
			{ text: "Done." },
		]);
		real.script("worker", [{ text: "Finished." }]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 1);
		expect(
			spawnSync("tmux", [
				"-S",
				real.tmux.socket,
				"set-environment",
				"-g",
				"NODE_OPTIONS",
				`--import=${SLOW_PROCESS_SAMPLING}${lateCapture ? "?delay-final" : ""}`,
			]).status,
		).toBe(0);
		writeFileSync(launch, "");
		await real.waitForRequests("worker", 1);
		expect(recordOf(real, "worker").kind).toBe("pane");
		const pidPath = join(worktreeOf(real, "worker"), "lingerer.pid");
		try {
			const pid = await waitFor(() => {
				const written = Number(readFileSync(pidPath, "utf8"));
				expect(written).toBeGreaterThan(1);
				return written;
			});
			const [, reply] = await real.waitForRequests("main", 2);
			const report = toolResults(reply).at(-1);
			expect(report).toContain("Outcome: completed");
			if (lateCapture) {
				expect(report).toContain("Process cleanup is uncertain");
			} else {
				expect(report).toContain("there is nothing to close.");
				expect(processAlive(pid)).toBe(false);
			}
		} finally {
			const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8")) : NaN;
			if (pid > 1 && processAlive(pid)) process.kill(pid, "SIGKILL");
		}
	});

	it.each(["Report", "Stop"])("reports process cleanup uncertainty in %s when the walk fails", async (delivery) => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, NO_PROCESS_TABLE].join(":"));
		const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"] });
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: false } }));
		git(real.cwd, "init", "-q");
		git(real.cwd, "commit", "--allow-empty", "-qm", "fixture");
		const stopping = delivery === "Stop";
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: "general-purpose", name: "worker", task: "Run a command.", background: stopping },
			},
			...(stopping
				? ([
						{ text: "Waiting." },
						{ tool: "subagent_stop", args: { agent: "worker" }, expectError: true },
					] satisfies FauxStep[])
				: []),
			{ text: "Done." },
		]);
		real.script("worker", [
			{ tool: "bash", args: { command: "echo ran" } },
			{ text: "Finished.", ...(stopping ? { until: join(real.cwd, "never") } : {}) },
		]);
		const pane = real.start(["--", "delegate"]);
		if (stopping) {
			await real.waitForRequests("worker", 2);
			await waitFor(() => expect(real.tmux.capture(pane, 80).join("\n")).toContain("Waiting."));
			real.tmux.sendKeys(pane, ["Stop the worker", "Enter"]);
		}
		const main = await real.waitForRequests("main", stopping ? 4 : 2);
		expect(toolResults(main.at(-1) ?? main[0]).at(-1)).toContain("Process cleanup is uncertain");
	});

	it("runs commands in its own worktree's sandbox: it writes there, reaches neither its checkout nor the daemon, and nothing it started outlives a command", async () => {
		const real = await startOrchestrator();
		pi = real;
		const checkout = realpathSync(real.cwd);
		const socket = join(process.env.PI_SERVER_DIR ?? "", "server.sock");
		const connect = `${quote(process.execPath)} -e ${quote(`require("net").connect(${JSON.stringify(socket)}).on("connect", () => { console.log("CONNECTED"); process.exit(0); }).on("error", (e) => { console.log(e.code); process.exit(1); })`)}`;
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Make it." } },
			{ text: "done" },
		]);
		real.script("gp", [
			{
				tool: "bash",
				args: {
					command:
						'printf made > made.txt && cat a.txt && printf "[%s|%s|%s]" "$PI_SERVER_DIR" "$TMUX" "$TMUX_PANE"',
				},
			},
			{ tool: "bash", args: { command: `printf x > ${quote(join(checkout, "escaped.txt"))}` }, expectError: true },
			{ tool: "bash", args: { command: connect }, expectError: true },
			{ tool: "bash", args: { command: leavingBehind(escaping("beats.jsonl", "gp-left"), "beats.jsonl") } },
			{
				tool: "bash",
				args: {
					command: `printf "require('node:test')('adds', () => require('node:assert').equal(1 + 1, 2));\\n" > sum.test.js && ${quote(process.execPath)} --test sum.test.js && git status --short`,
				},
			},
			{ text: "Made it." },
		]);
		real.start(["--", "delegate"]);
		const main = await real.waitForRequests("main", 2);

		const gp = real.requests("gp");
		expect(gp).toHaveLength(6);
		expect(toolNames(gp[0])).toEqual(expect.arrayContaining(["bash", "edit", "write", "read"]));
		const [made, escaped, daemon, , tested] = toolResults(gp[5]);
		expect(made).toBe("one\n[||]");
		expect(escaped).toMatch(/Operation not permitted|Read-only file system/);
		expect(existsSync(join(checkout, "escaped.txt"))).toBe(false);
		await expect(real.rows()).resolves.toBeDefined();
		expect(daemon).not.toContain("CONNECTED");

		expect(tested).toMatch(/pass 1\n/);
		expect(tested).toMatch(/\?\? made\.txt/);
		const report = toolResults(main[1]).at(-1);
		expect(report).toMatch(/Changes since its baseline: .*A made\.txt/);
		expect(git(checkout, "status", "--porcelain")).toBe("");
		expect(await quietAfterBeats(join(worktreeOf(real, "gp"), "beats.jsonl"))).toEqual({
			started: true,
			quiet: true,
		});
	});

	it("takes turns between its commands and its file tools, which a link its command made does not lead out of its worktree", async () => {
		const real = await startOrchestrator();
		pi = real;
		const checkout = realpathSync(real.cwd);
		writeFileSync(join(checkout, "secret.txt"), "TRACKED-SECRET\n");
		git(checkout, "add", "secret.txt");
		git(checkout, "commit", "-q", "-m", "secret");
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...readJson(settings), permissions: { deny: ["Read(secret.txt)"] } }));
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Mix them." } },
			{ text: "done" },
		]);
		real.script("gp", [
			{ tool: "bash", args: { command: `ln -s ${quote(checkout)} out` } },
			{ tool: "write", args: { path: "out/x.txt", content: "escaped\n" }, expectError: true },
			{ tool: "read", args: { path: "secret.txt" }, expectError: true },
			{ tool: "write", args: { path: "ok.txt", content: "fine\n" } },
			{ tool: "bash", args: { command: "cat ok.txt" } },
			{ tool: "read", args: { path: "ok.txt" } },
			{ text: "Mixed." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);

		const gp = real.requests("gp");
		expect(gp).toHaveLength(7);
		const [linked, escaped, secret, wrote, catted, read] = toolResults(gp[6]);
		expect(linked).toBe("(no output)");
		expect(escaped).toMatch(/outside this run's worktree/);
		expect(existsSync(join(checkout, "x.txt"))).toBe(false);
		expect(secret).toMatch(/Blocked by permission rule \(deny\): Read\(secret\.txt\)/);
		expect(wrote).toMatch(/Successfully wrote/);
		expect(catted).toBe("fine\n");
		expect(read).toBe("fine\n");
		expect(JSON.stringify(gp)).not.toContain("TRACKED-SECRET");
	});

	it("confines write and edit in a run without bash", async () => {
		const real = await startOrchestrator();
		pi = real;
		mkdirSync(join(real.cwd, ".vscode"));
		writeFileSync(join(real.cwd, ".vscode/settings.json"), "original\n");
		git(real.cwd, "add", ".");
		git(real.cwd, "commit", "-qm", "editor settings");
		real.script("main", [
			{
				tool: "subagent",
				args: {
					agent: {
						name: "writer",
						description: "Writes files",
						instructions: "Edit files",
						tools: ["write", "edit"],
					},
					name: "writer",
					task: "Edit files.",
				},
			},
			{ text: "Done." },
		]);
		real.script("writer", [
			{ tool: "write", args: { path: ".vscode/settings.json", content: "changed\n" }, expectError: true },
			{ tool: "write", args: { path: ".pi/x", content: "changed\n" }, expectError: true },
			{
				tool: "edit",
				args: { path: ".vscode/settings.json", edits: [{ oldText: "original", newText: "edited" }] },
				expectError: true,
			},
			{ tool: "write", args: { path: "source.txt", content: "fine\n" } },
			{ text: "Done." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		const requests = real.requests("writer");
		expect(requests).toHaveLength(5);
		expect(toolNames(requests[0])).not.toContain("bash");
		const [editor, agent, edit, written] = toolResults(requests[4]);
		expect(editor).toContain("protected path .vscode");
		expect(agent).toContain("protected path .pi");
		expect(edit).toContain("protected path .vscode");
		expect(written).toContain("Successfully wrote");
		const worktree = worktreeOf(real, "writer");
		expect(readFileSync(join(worktree, ".vscode/settings.json"), "utf8")).toBe("original\n");
		expect(existsSync(join(worktree, ".pi/x"))).toBe(false);
		expect(readFileSync(join(worktree, "source.txt"), "utf8")).toBe("fine\n");
		expect(existsSync(join(real.agentDir, "bluclawd", "run-tmp", recordOf(real, "writer").runId))).toBe(false);
	});

	it("searches the run's files when pi's private tool directory is unreadable", async () => {
		const real = await startOrchestrator();
		pi = real;
		mkdirSync(join(real.agentDir, "bin"));
		writeFileSync(join(real.agentDir, "bin/rg"), "#!/bin/sh\nexit 127\n", { mode: 0o700 });
		const agent = { name: "searcher", description: "Search files", instructions: "Search files", tools: ["grep"] };
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...readJson(settings), defaultTools: ["+grep"] }));
		real.script("main", [
			{ tool: "subagent", args: { agent, name: "searcher", task: "Find the word one." } },
			{ text: "Done." },
		]);
		real.script("searcher", [{ tool: "grep", args: { pattern: "^one$" } }, { text: "Done." }]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		expect(toolResults(real.requests("searcher")[1])).toEqual(["a.txt:1: one"]);
	});

	it.each([undefined, false])("uses the global .gitignore search setting (%s) in runs", async (respectGitignore) => {
		const real = await startOrchestrator();
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({ ...readJson(settings), defaultTools: ["+grep", "+find"], search: { respectGitignore } }),
		);
		mkdirSync(join(real.cwd, ".pi"));
		new ProjectTrustStore(real.agentDir).set(realpathSync(real.cwd), true);
		writeFileSync(
			join(real.cwd, ".pi", "settings.json"),
			JSON.stringify({ search: { respectGitignore: respectGitignore === false } }),
		);
		mkdirSync(join(real.cwd, "dist"));
		writeFileSync(join(real.cwd, ".gitignore"), "dist/\n");
		writeFileSync(join(real.cwd, "dist", "bundle.js"), "bundle fixture\n");
		git(real.cwd, "add", "-f", ".gitignore", ".pi/settings.json", "dist/bundle.js");
		git(real.cwd, "commit", "-qm", "search fixture");
		const agent = {
			name: "searcher",
			description: "Search files",
			instructions: "Search files",
			tools: ["grep", "find", "read"],
		};
		real.script("main", [
			{ tool: "subagent", args: { agent, name: "searcher", task: "Search the project." } },
			{ text: "Done." },
		]);
		real.script("searcher", [
			{ tool: "grep", args: { pattern: "bundle fixture" } },
			{ tool: "find", args: { pattern: "*.js" } },
			{ tool: "read", args: { path: "dist/bundle.js" } },
			{ text: "Done." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		const [grep, find, read] = toolResults(real.requests("searcher")[3]);
		expect(grep).toBe(respectGitignore === false ? "dist/bundle.js:1: bundle fixture" : "No matches found");
		expect(find).toBe(respectGitignore === false ? "dist/bundle.js" : "No files found matching pattern");
		expect(read).toBe("bundle fixture\n");
	});

	it("refuses a run's runtime-backed tools when its orchestrator's sandbox is unavailable", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"] });
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({
				...readJson(settings),
				defaultTools: ["+grep"],
				sandbox: { enabled: true, filesystem: { denyWrite: ["**/.blocked*"] }, invalidRuntimeKey: true },
			}),
		);
		writeFileSync(join(real.cwd, "a.txt"), "one\n");
		git(real.cwd, "init", "-q");
		git(real.cwd, "add", ".");
		git(real.cwd, "commit", "-qm", "fixture");
		const agent = {
			name: "worker",
			description: "Try each runtime-backed tool",
			instructions: "Try each runtime-backed tool",
			tools: ["bash", "write", "edit", "grep"],
		};
		real.script("main", [
			{ tool: "subagent", args: { agent, name: "worker", task: "Try the tools." } },
			{ text: "Done." },
		]);
		real.script("worker", [
			{ tool: "bash", args: { command: "cat a.txt" }, expectError: true },
			{ tool: "write", args: { path: "new.txt", content: "new" }, expectError: true },
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }, expectError: true },
			{ tool: "grep", args: { pattern: "one" }, expectError: true },
			{ text: "All four refused." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		expect(toolResults(real.requests("worker")[4])).toEqual(
			Array(4).fill(expect.stringMatching(/its orchestrator's sandbox cannot run.*invalidRuntimeKey/)),
		);
	});

	it("admits a read-only run with writer tools in a checkout with no Git history", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"] });
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({ ...readJson(settings), sandbox: { enabled: true, profile: "read-only" } }),
		);
		writeFileSync(join(real.cwd, "a.txt"), "one\n");
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "reader", task: "Read the checkout." } },
			{ text: "Done." },
		]);
		real.script("reader", [
			{ tool: "bash", args: { command: 'cat a.txt && printf temp > "$TMPDIR/allowed.txt"' } },
			{ tool: "bash", args: { command: "printf denied > a.txt" }, expectError: true },
			{ text: "Finished." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		expect(toolResults(real.requests("reader")[2])).toEqual([
			"one\n",
			expect.stringMatching(/Command exited with code [1-9]/),
		]);
		expect(recordOf(real, "reader").cwd).toBe(realpathSync(real.cwd));
		expect(existsSync(worktreeOf(real, "reader"))).toBe(false);
		expect(readFileSync(join(real.cwd, "a.txt"), "utf8")).toBe("one\n");
	});

	it.each(["off", "workspace", "custom"])(
		"gives a read-only writer its own worktree when it resumes with %s",
		{ timeout: piStartsTimeout(2) },
		async (profile) => {
			const real = await startOrchestrator();
			pi = real;
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...readJson(settings), sandbox: { enabled: true, profile: "read-only" } }),
			);
			real.script("main", [
				{ tool: "subagent", args: { agent: "general-purpose", name: "worker", task: "Read the checkout." } },
				{ text: "First generation finished." },
				{ tool: "subagent_resume", args: { agent: "worker", task: "Write to your worktree." } },
				{ text: "Resume started." },
				{ text: "Resume report received." },
			]);
			real.script("worker", [
				{ tool: "read", args: { path: "a.txt" } },
				{ text: "I read the checkout." },
				{ tool: "read", args: { path: "a.txt" } },
				{ tool: "write", args: { path: "a.txt", content: "worktree\n" } },
				{ tool: "bash", args: { command: "cat a.txt" } },
				{ text: "I changed my worktree." },
			]);
			const pane = real.start(["--", "delegate"]);
			const screen = () => real.tmux.capture(pane, 100).join("\n");
			await real.waitForRequests("main", 2);
			await waitFor(() => expect(screen()).toContain("First generation finished."));
			expect(existsSync(worktreeOf(real, "worker"))).toBe(false);
			real.tmux.sendKeys(pane, [profile === "off" ? "/sandbox off" : `/sandbox profile ${profile}`, "Enter"]);
			await waitFor(() => expect(screen()).toContain(profile === "off" ? "Sandbox: off." : `Profile: ${profile}.`));
			real.tmux.sendKeys(pane, ["Resume the writer", "Enter"]);
			const requests = await real.waitForRequests("worker", 6);
			expect(toolResults(requests[5]).slice(-3)).toEqual([
				"one\n",
				expect.stringContaining("Successfully wrote"),
				"worktree\n",
			]);
			expect(readFileSync(join(real.cwd, "a.txt"), "utf8")).toBe("one\n");
			expect(readFileSync(join(worktreeOf(real, "worker"), "a.txt"), "utf8")).toBe("worktree\n");
		},
	);

	it(
		"keeps a working run's sandbox and takes the live read-only profile at Resume",
		{ timeout: piStartsTimeout(2) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"] });
			pi = real;
			const settings = join(real.agentDir, "settings.json");
			const gate = join(real.cwd, "..", "finish-first-generation");
			writeFileSync(join(real.cwd, "a.txt"), "one\n");
			git(real.cwd, "init", "-q");
			git(real.cwd, "add", ".");
			git(real.cwd, "commit", "-qm", "fixture");
			real.script("main", [
				{
					tool: "subagent",
					args: { agent: "general-purpose", name: "worker", task: "Make a change.", background: true },
				},
				{ text: "First generation started." },
				{ text: "First report received." },
				{ tool: "subagent_resume", args: { agent: "worker", task: "Check the checkout." } },
				{ text: "Resume started." },
				{ text: "Resume report received." },
			]);
			const write = { tool: "write", args: { path: "a.txt", content: "worktree\n" } };
			real.script("worker", [
				{ ...write, until: gate },
				{ text: "First generation finished." },
				{ ...write, expectError: true },
				{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }, expectError: true },
				{
					tool: "bash",
					args: { command: 'cat a.txt && printf temp > "$TMPDIR/allowed.txt" && cat "$TMPDIR/allowed.txt"' },
				},
				{ text: "Resume finished." },
			]);
			const pane = real.start(["--", "delegate"]);
			const screen = () => real.tmux.capture(pane, 100).join("\n");
			await real.waitForRequests("worker", 1);
			await waitFor(() => expect(screen()).toContain("First generation started."));
			real.tmux.sendKeys(pane, ["/sandbox on", "Enter"]);
			await waitFor(() =>
				expect(screen()).toMatch(/Runs admitted with the sandbox off keep their current policy:.*worker\./s),
			);
			real.tmux.sendKeys(pane, ["/sandbox profile read-only", "Enter"]);
			await waitFor(() => expect(screen()).toContain("Profile: read-only."));
			writeFileSync(
				settings,
				JSON.stringify({ ...readJson(settings), sandbox: { enabled: true, profile: "workspace" } }),
			);
			writeFileSync(gate, "");
			await waitFor(() => expect(screen()).toContain("First report received."));
			expect(readFileSync(join(worktreeOf(real, "worker"), "a.txt"), "utf8")).toBe("worktree\n");
			real.tmux.sendKeys(pane, ["Resume with the live profile", "Enter"]);
			const requests = await real.waitForRequests("worker", 6);
			expect(toolResults(requests[5]).slice(-3)).toEqual([
				expect.stringContaining("outside this run's session temp"),
				expect.stringContaining("outside this run's session temp"),
				"one\ntemp",
			]);
			expect(recordOf(real, "worker").cwd).toBe(realpathSync(real.cwd));
			expect(readFileSync(join(real.cwd, "a.txt"), "utf8")).toBe("one\n");
		},
	);

	it("carries a terminal session release into the next run's file tools and shell", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi({ extensions: ["agent-view", "subagents", "sandbox"] });
		pi = real;
		const home = process.env.HOME ?? "";
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: true } }));
		mkdirSync(join(home, ".config/gh"), { recursive: true });
		writeFileSync(join(home, ".config/gh/hosts.yml"), "gh-fixture\n");
		writeFileSync(join(real.cwd, ".env"), "project-fixture\n");
		git(real.cwd, "init", "-q");
		git(real.cwd, "add", ".env");
		git(real.cwd, "commit", "-qm", "fixture");
		const launch = (name: string) => ({ tool: "subagent", args: { agent: "general-purpose", name, task: "Read." } });
		real.script("main", [
			launch("first"),
			{ text: "First finished." },
			launch("second"),
			{ text: "Second finished." },
		]);
		for (const run of ["first", "second"]) {
			const refused = run === "first" ? { expectError: true as const } : {};
			real.script(run, [
				{ tool: "read", args: { path: ".env" }, expectError: true },
				{ tool: "read", args: { path: "~/.config/gh/hosts.yml" }, ...refused },
				{ tool: "bash", args: { command: 'cat "$HOME/.config/gh/hosts.yml"' }, ...refused },
				{ text: "Done." },
			]);
		}
		const pane = real.start(["--", "delegate"]);
		const screen = () => real.tmux.capture(pane, 80).join("\n");
		await real.waitForRequests("main", 2);
		const [beforeProject, beforeHome, beforeBash] = toolResults(real.requests("first")[3]);
		expect(beforeProject).toContain("default secret");
		expect(beforeHome).toContain("/sandbox allow ~/.config/gh");
		expect(beforeBash).toMatch(/Command exited with code [1-9]\d*$/);
		expect(beforeBash).not.toContain("gh-fixture");
		await waitFor(() => expect(screen()).toContain("First finished."));
		real.tmux.sendKeys(pane, ["/sandbox allow ~/.config/gh", "Enter"]);
		await waitFor(() => expect(screen()).toMatch(/Released|Allowed/i));
		real.tmux.sendKeys(pane, ["Delegate again", "Enter"]);
		await real.waitForRequests("main", 4);
		const [afterProject, afterHome, afterBash] = toolResults(real.requests("second")[3]);
		expect(afterProject).toContain("default secret");
		expect(afterHome).toBe("gh-fixture\n");
		expect(afterBash).toBe("gh-fixture\n");
	});

	it("reads sandbox-only credential files and honors user deny rules with the sandbox off", async () => {
		const real = await startOrchestrator();
		pi = real;
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({
				...readJson(settings),
				sandbox: { enabled: false },
				permissions: { deny: [`Read(/${join(realpathSync(real.cwd), "a.txt")})`] },
			}),
		);
		writeFileSync(join(real.cwd, ".env"), "project-fixture\n");
		git(real.cwd, "add", ".env");
		git(real.cwd, "commit", "-qm", "fixture");
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "reader", task: "Read." } },
			{ text: "Done." },
		]);
		real.script("reader", [
			{ tool: "read", args: { path: ".env" } },
			{ tool: "read", args: { path: join(real.agentDir, "auth.json") } },
			{ tool: "read", args: { path: "a.txt" }, expectError: true },
			{ tool: "bash", args: { command: "cat a.txt" }, expectError: true },
			{ tool: "write", args: { path: join(real.cwd, "a.txt"), content: "changed" }, expectError: true },
			{
				tool: "edit",
				args: { path: ".git", edits: [{ oldText: "gitdir:", newText: "changed:" }] },
				expectError: true,
			},
			{ tool: "bash", args: { command: "cat .env" } },
			{ text: "Done." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		const [project, auth, read, deniedShell, write, edit, bash] = toolResults(real.requests("reader")[7]);
		expect(project).toBe("project-fixture\n");
		expect(auth).toContain('"type":"api_key"');
		expect(read).toMatch(/Blocked by permission rule.*Read\(.*\/a\.txt\)/);
		expect(deniedShell).toMatch(/Blocked by permission rule.*Read\(.*\/a\.txt\)/);
		expect(write).toContain("outside this run's worktree");
		expect(edit).toContain("is Git's own state");
		expect(bash).toBe("project-fixture\n");
	});

	it(
		"runs commands after pi's shellCommandPrefix, as pi's bash does, and holds them to deny rules as the model wrote them",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const gate = join(real.cwd, "..", "prefixed");
			real.script("main", [
				{ tool: "subagent", args: { agent: "general-purpose", name: "gp1", task: "Echo." } },
				{ tool: "subagent", args: { agent: "general-purpose", name: "gp2", task: "Echo." }, until: gate },
				{ text: "done" },
			]);
			real.script("gp1", [{ tool: "bash", args: { command: 'echo "[$PFX]"' } }, { text: "Echoed." }]);
			real.script("gp2", [
				{ tool: "bash", args: { command: 'echo "[$PFX]"' } },
				{ tool: "bash", args: { command: "export Y=1" }, expectError: true },
				{ text: "Echoed." },
			]);
			real.start(["--", "delegate"]);
			await real.waitForRequests("main", 2);
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({
					...readJson(settings),
					shellCommandPrefix: "export PFX=applied",
					permissions: { deny: ["Bash(export *)"] },
				}),
			);
			writeFileSync(gate, "");
			await real.waitForRequests("main", 3);

			expect(toolResults(real.requests("gp1")[1])).toEqual(["[]\n"]);
			const [prefixed, denied] = toolResults(real.requests("gp2")[2]);
			expect(prefixed).toBe("[applied]\n");
			expect(denied).toMatch(/Blocked by permission rule \(deny\): Bash\(export \*\)/);
		},
	);

	it("is stopped only once every process its command started has ended, wherever it went", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Run it." }, expectError: true },
			{ text: "stopped" },
		]);
		real.script("gp", [
			{ tool: "bash", args: { command: `${escaping("beats.jsonl", "gp-stop")}; sleep 600` }, expectError: true },
			{ text: "Never." },
		]);
		const pane = real.start(["--", "delegate"]);
		await waitFor(() => expect(recordOf(real, "gp").status).toBe("running"));
		const beats = join(worktreeOf(real, "gp"), "beats.jsonl");
		await waitFor(() => expect(readHeartbeats(beats).some((beat) => beat.ppid === 1)).toBe(true));

		real.tmux.sendKeys(pane, ["Escape"]);
		await waitFor(() => expect(recordOf(real, "gp").status).toBe("cancelled"));
		expect(await quietAfterBeats(beats)).toEqual({ started: true, quiet: true });
		expect(existsSync(beats)).toBe(true);
	});

	it("ends what its command started when its host is killed mid-command, and says it failed", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Run it.", background: true } },
			{ text: "waiting" },
			{ text: "seen" },
		]);
		real.script("gp", [
			{ tool: "bash", args: { command: `${escaping("beats.jsonl", "gp-owner")}; sleep 600` }, expectError: true },
			{ text: "Never." },
		]);
		real.start(["--", "delegate"]);
		await waitFor(() => expect(recordOf(real, "gp").status).toBe("running"));
		const beats = join(worktreeOf(real, "gp"), "beats.jsonl");
		await waitFor(() => expect(readHeartbeats(beats).some((beat) => beat.ppid === 1)).toBe(true));

		const runDir = runDirOf(real.agentDir, "gp");
		process.kill(storedHost(runDir).hostPid, "SIGKILL");
		await waitFor(() => expect(recordOf(real, "gp").status).toBe("failed"));
		expect(recordOf(real, "gp").errorMessage?.split("\n")[0]).toBe(
			`The run's host ended before its pi did; see rpc-host.error and rpc-child.stderr in ${runDir}.`,
		);
		expect(await quietAfterBeats(beats)).toEqual({ started: true, quiet: true });
	});

	it("ends what its command started once its orchestrator crashed and its host and pi were killed, before its slot frees", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Run it.", background: true } },
			{ text: "waiting" },
		]);
		real.script("gp", [
			{ tool: "bash", args: { command: `${escaping("beats.jsonl", "gp-lost")}; sleep 600` } },
			{ text: "Never." },
		]);
		const orchestrator = real.start(["--", "delegate"]);
		await waitFor(() => expect(recordOf(real, "gp").status).toBe("running"));
		const beats = join(worktreeOf(real, "gp"), "beats.jsonl");
		await waitFor(() => expect(readHeartbeats(beats).some((beat) => beat.ppid === 1)).toBe(true));

		crash(real, orchestrator);
		const { hostPid } = storedHost(runDirOf(real.agentDir, "gp"));
		process.kill(-hostPid, "SIGKILL");
		await waitFor(() => Date.now() - statSync(beats).mtimeMs > 500);
		expect(await quietAfterBeats(beats)).toEqual({ started: true, quiet: true });
	});

	it("asks its orchestrator before a command reaches a host, and reaches none the user refuses", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Fetch.", background: true } },
			{ text: "waiting" },
			{ text: "seen" },
		]);
		real.script("gp", [
			{ tool: "bash", args: { command: "curl -s -o /dev/null -w '%{http_code}' http://example.com/" } },
			{ text: "Could not fetch." },
		]);
		const orchestrator = real.start(["--", "delegate"]);
		const screen = () => unwrapped(real, orchestrator);
		await waitFor(() => expect(screen()).toContain(squeezed("network access to example.com:80")));
		const { runId } = recordOf(real, "gp");
		expect(screen()).toContain(squeezed(`Subagent "gp" (${runId}), generation 0, asks for approval`));
		real.tmux.sendKeys(orchestrator, ["Down", "Enter"]);
		const [, fetched] = await real.waitForRequests("gp", 2);
		expect(toolResults(fetched).at(-1)).not.toMatch(/^200/);
	});

	it.each(["RPC", "pane"])(
		"asks for network access for a nested %s run",
		{ timeout: piStartsTimeout(4) },
		async (kind) => {
			const server = createServer((_request, response) => response.end("LOCAL RESPONSE"));
			await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
			try {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("The HTTP fixture has no TCP address");
				const target = `127.0.0.1:${address.port}`;
				const runsInPanes = kind === "pane";
				const real = await startOrchestrator({ runsInPanes, extensions: [...DEFAULT_EXTENSIONS, "sandbox"] });
				pi = real;
				const settings = join(real.agentDir, "settings.json");
				writeFileSync(settings, JSON.stringify({ ...readJson(settings), sandbox: { enabled: true } }));
				const launch = (name: string) => ({
					tool: "subagent",
					args: { agent: "general-purpose", name, task: `Run ${name}.` },
				});
				const fetch = {
					tool: "bash",
					args: {
						command: `curl --noproxy '' -fsS --max-time ${Math.ceil((2 * readinessMs) / 1000)} http://${target}/`,
					},
				};
				real.script("main", [launch("fixer"), launch("second"), { text: "Done." }]);
				real.script("fixer", [launch("reviewer"), { text: "Reviewed." }]);
				real.script("reviewer", [fetch, { text: "Fetched." }]);
				real.script("second", [fetch, { text: "Fetched with the shared approval." }]);
				const root = real.start(["--", "delegate"]);
				await real.waitForRequests("reviewer", 1);
				const asking = runsInPanes ? runPaneSession(recordOf(real, "reviewer").runId, 0) : root;
				const screen = () => unwrapped(real, asking);
				const question = squeezed(`network access to ${target}`);
				await waitFor(() => expect(screen()).toContain(question));
				if (runsInPanes) {
					expect(screen()).toContain(squeezed("Allow this subagent"));
					expect(unwrapped(real, root)).not.toContain(question);
				} else {
					expect(screen()).toContain(squeezed("reviewer ← fixer ← you"));
				}
				expect(real.requests("reviewer")).toHaveLength(1);
				real.tmux.sendKeys(asking, ["Enter"]);
				const [, fetched] = await real.waitForRequests("reviewer", 2);
				expect(toolResults(fetched).at(-1)).toBe("LOCAL RESPONSE");
				const [, again] = await real.waitForRequests("second", 2);
				expect(toolResults(again).at(-1)).toBe("LOCAL RESPONSE");
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	);
});
