import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { processAlive } from "../daemon/processes.ts";
import { runMachMarker } from "../daemon/run-members.ts";
import { parseSandbox } from "../ext/sandbox/config.ts";
import { endRunProcesses, prepareRunContainment, runProcesses } from "../ext/sandbox/run-containment.ts";
import { rpcDenyRules } from "../ext/subagents/rpc-runs.ts";
import { defaultRunSandboxInputs, type RunSandboxState } from "../ext/subagents/run-sandbox-inputs.ts";
import { createRunShell, type RunShellScope, runShellTmp } from "../ext/subagents/run-shell.ts";
import { captureRunBaseline, materializeWorktree, worktreePath } from "../ext/subagents/run-worktree.ts";
import { descendantCommand, leavingBehind, readHeartbeats, readinessMs } from "./helpers/heartbeats.ts";
import { waitFor } from "./helpers/wait-for.ts";

const supported =
	(process.platform === "darwin" || process.platform === "linux") &&
	SandboxManager.isSupportedPlatform() &&
	SandboxManager.checkDependencies().errors.length === 0;

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

function on(cwd: string, config: Record<string, unknown>): RunSandboxState {
	const setting = parseSandbox({ enabled: true, ...config });
	if (setting.kind !== "on") throw new Error("Expected a valid enabled sandbox");
	return { ...setting, cwd };
}

function deniedByDefault(agentDir: string) {
	const read = rpcDenyRules(agentDir, []);
	if (!read.ok) throw new Error(read.error);
	return read.deny;
}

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

describe("a run's shell where it cannot be contained", () => {
	it("is refused off macOS and Linux, saying so", async () => {
		expect(await prepareRunContainment("win32")).toEqual({
			ok: false,
			reason: expect.stringMatching(/only on macOS and Linux, not on win32/),
		});
	});
});

it("runs unconfined with the orchestrator's environment except run and pane plumbing", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-shell-off-")));
	try {
		const cwd = join(dir, "worktree");
		mkdirSync(cwd);
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "outside\n");
		const shell = createRunShell(
			{ runId: "off", runDir: dir, workspace: { root: cwd, source: cwd, gitDir: join(cwd, ".git") }, deny: [] },
			{ agentDir: dir, ask: async () => false, sandbox: { ...defaultRunSandboxInputs, state: { kind: "off" } } },
		);
		let output = "";
		const result = await shell.exec(
			`cat ${quote(outside)} && printf changed > ${quote(outside)} && printf '[%s|%s|%s|%s|%s|%s]' "$EXA_API_KEY" "$TMPDIR" "$BLUCLAWD_FIXTURE" "$PI_SERVER_DIR" "$TMUX" "$TMUX_PANE"`,
			cwd,
			{
				env: {
					PATH: "/usr/bin:/bin",
					TMPDIR: dir,
					EXA_API_KEY: "fixture-token",
					BLUCLAWD_FIXTURE: "fixture",
					PI_SERVER_DIR: "fixture",
					TMUX: "fixture",
					TMUX_PANE: "fixture",
				},
				onData: (data) => {
					output += data.toString();
				},
			},
		);
		expect(result.exitCode).toBe(0);
		expect(output).toBe(`outside\n[fixture-token|${dir}||||]`);
		expect(readFileSync(outside, "utf8")).toBe("changed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ends an unconfined command's remaining processes before returning its result", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-shell-off-")));
	const beats = join(dir, "command.jsonl");
	const shell = createRunShell(
		{ runId: "off", runDir: dir, cwd: dir, deny: [] },
		{ agentDir: dir, ask: async () => false, sandbox: { ...defaultRunSandboxInputs, state: { kind: "off" } } },
	);
	try {
		const result = await shell.exec(
			`${leavingBehind(descendantCommand("inherited-stdio", beats, "off-command", 4 * readinessMs), beats)}; exit 7`,
			dir,
			{ onData: () => {}, timeout: (2 * readinessMs) / 1000 },
		);
		expect(result.exitCode).toBe(7);
		const [child] = readHeartbeats(beats);
		if (!child) throw new Error("The command's child never started");
		expect(processAlive(child.pid)).toBe(false);
	} finally {
		const [child] = readHeartbeats(beats);
		if (child && processAlive(child.pid)) {
			for (const pid of [child.pid, child.ppid]) {
				if (pid > 1) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ends an unconfined Bash job in its own process group", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-shell-job-")));
	const shell = createRunShell(
		{ runId: "off", runDir: dir, cwd: dir, deny: [] },
		{ agentDir: dir, ask: async () => false, sandbox: { ...defaultRunSandboxInputs, state: { kind: "off" } } },
	);
	let output = "";
	try {
		await shell.exec(`set -m; sleep ${(4 * readinessMs) / 1000} >/dev/null 2>&1 & echo $!`, dir, {
			onData: (data) => {
				output += data.toString();
			},
		});
		const pid = Number(output.trim());
		expect(pid).toBeGreaterThan(1);
		expect(processAlive(pid)).toBe(false);
	} finally {
		const pid = Number(output.trim());
		if (pid > 1 && processAlive(pid)) process.kill(pid, "SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reports uncertainty when an unconfined Bash job survives SIGKILL", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-shell-survivor-")));
	const pidFile = join(dir, "job.pid");
	const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0);
	const uncertain = vi.fn();
	const shell = createRunShell(
		{ runId: "off", runDir: dir, cwd: dir, deny: [] },
		{
			agentDir: dir,
			ask: async () => false,
			sandbox: { ...defaultRunSandboxInputs, state: { kind: "off" } },
			processCleanupUncertain: uncertain,
		},
	);
	const kill = process.kill;
	const intercepted = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
		return signal === "SIGKILL" && Math.abs(target) === pid() ? true : kill(target, signal);
	});
	try {
		await shell.exec(`set -m; sleep ${(4 * readinessMs) / 1000} >/dev/null 2>&1 & echo $! > ${quote(pidFile)}`, dir, {
			onData: () => {},
		});
		expect(pid()).toBeGreaterThan(1);
		expect(processAlive(pid())).toBe(true);
		expect(uncertain).toHaveBeenCalledOnce();
	} finally {
		intercepted.mockRestore();
		const child = pid();
		if (child > 1 && processAlive(child)) process.kill(child, "SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
});

describe.skipIf(!supported)("a run's shell, on the operating system", () => {
	let root: string;
	let source: string;
	let sibling: string;
	let agentDir: string;
	let home: string;
	let homeBefore: string | undefined;
	let runDir: string;
	let scope: RunShellScope;
	let worktree: string;
	let sockets: Server[] = [];
	const asked: { host: string; port: number | undefined }[] = [];
	let shell: ReturnType<typeof createRunShell>;

	async function run(command: string, signal?: AbortSignal): Promise<{ code: number | null; output: string }> {
		let output = "";
		const { exitCode } = await shell.exec(command, worktree, {
			onData: (data) => {
				output += data.toString();
			},
			signal,
			timeout: (2 * readinessMs) / 1000,
		});
		return { code: exitCode, output };
	}

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-run-shell-")));
		source = join(root, "source");
		sibling = join(root, "sibling");
		agentDir = join(root, "agent");
		home = join(root, "home");
		homeBefore = process.env.HOME;
		process.env.HOME = home;
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(join(home, ".ssh", "id_ed25519"), "SSH-SECRET\n");
		writeFileSync(join(home, ".netrc"), "NETRC-SECRET\n");
		mkdirSync(join(home, ".pi", "server"), { recursive: true });
		writeFileSync(join(home, ".pi", "server", "remote.json"), "REMOTE-SECRET\n");
		const runId = `sub_${randomUUID()}`;
		runDir = join(agentDir, "bluclawd", "subagents", "session", runId);
		for (const dir of [source, sibling, join(runDir, "approvals", "0")]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(runDir, "definition.json"), "{}\n");
		writeFileSync(join(agentDir, "auth.json"), "AGENT-CREDENTIAL\n");
		writeFileSync(join(agentDir, "models.json"), "MODELS-SECRET\n");
		writeFileSync(join(sibling, "s.txt"), "SIBLING-SECRET\n");
		writeFileSync(join(source, "a.txt"), "one\n");
		writeFileSync(join(source, "secret.txt"), "TRACKED-SECRET\n");
		writeFileSync(join(source, "locked.txt"), "locked\n");
		mkdirSync(join(source, "keys"));
		writeFileSync(join(source, "keys", "k.pem"), "PEM-SECRET\n");
		writeFileSync(join(source, "keys", "id.txt"), "ID-SECRET\n");
		git(source, "init", "-q");
		git(source, "add", ".");
		git(source, "commit", "-q", "-m", "start");
		const captured = captureRunBaseline(source, runId);
		if (!captured.ok) throw new Error(captured.error);
		worktree = worktreePath(agentDir, runId);
		await materializeWorktree({ root: worktree, baseline: captured.baseline });
		scope = {
			runId,
			runDir,
			workspace: { root: worktree, source: captured.baseline.source, gitDir: captured.baseline.gitDir },
			deny: [
				{ cwd: source, rules: ["Read(secret.txt)", "Read(**/*.pem)", "Read(/keys/id.txt)", "Edit(locked.txt)"] },
				...deniedByDefault(agentDir),
			],
		};
		for (const name of ["daemon.sock", "tmux.sock"]) {
			const server = createServer((socket) => socket.end("hello\n"));
			await new Promise<void>((resolve) => server.listen(join(root, name), resolve));
			sockets.push(server);
		}
		shell = createRunShell(scope, {
			agentDir,
			sandbox: {
				defaultSecrets: true,
				releases: [],
				state: on(source, {
					filesystem: { allowWrite: [sibling], denyRead: [join(sibling, "s.txt")] },
					credentials: { envVars: [{ name: "RUN_SHELL_HIDDEN", mode: "deny" }] },
				}),
			},
			ask: async (request) => {
				asked.push(request);
				return false;
			},
		});
	}, 4 * readinessMs);

	afterAll(async () => {
		for (const server of sockets) server.close();
		sockets = [];
		await SandboxManager.reset();
		if (homeBefore === undefined) delete process.env.HOME;
		else process.env.HOME = homeBefore;
		rmSync(runShellTmp(agentDir, scope.runId), { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(process.platform !== "linux")("refuses the run's shell if Linux cannot enforce a write rule", async () => {
		const restricted = createRunShell(
			{ ...scope, deny: [...scope.deny, { cwd: source, rules: ["Write(**/.env*)"] }] },
			{ agentDir, ask: async () => false },
		);
		try {
			await expect(restricted.exec("true", worktree, { onData: () => {} })).rejects.toThrow(
				/\*\*\/\.env\*.*literal path/,
			);
		} finally {
			await SandboxManager.reset();
		}
	});

	it("runs a command in the worktree, writing there and in its own temp directory", async () => {
		const result = await run('printf made > made.txt && printf temp > "$TMPDIR/t.txt" && cat a.txt');
		expect(result).toMatchObject({ code: 0, output: "one\n" });
		expect(readFileSync(join(worktree, "made.txt"), "utf8")).toBe("made");
		expect(readFileSync(join(runShellTmp(agentDir, scope.runId), "t.txt"), "utf8")).toBe("temp");
	});

	it.each([".pi", ".agents", ".vscode", ".idea", ".claude"])("cannot create %s in the worktree", async (path) => {
		expect((await run(`mkdir ${path}`)).code).not.toBe(0);
		expect(existsSync(join(worktree, path))).toBe(false);
	});

	it("cannot create .mcp.json in the worktree", async () => {
		expect((await run("touch .mcp.json")).code).not.toBe(0);
		expect(existsSync(join(worktree, ".mcp.json"))).toBe(false);
	});

	it("writes nothing outside its worktree: the checkout, a sibling, through a link, or a temp directory others share", async () => {
		const escapes = [
			`printf x > ${quote(join(source, "escaped.txt"))}`,
			`printf x > ${quote(join(source, "a.txt"))}`,
			`printf x > ${quote(join(sibling, "escaped.txt"))}`,
			`ln -s ${quote(source)} out && printf x > out/linked.txt`,
			"mkdir -p /tmp/claude && printf x > /tmp/claude/escaped-run-shell.txt",
			"printf x > locked.txt",
		];
		for (const command of escapes) expect((await run(command)).code, command).not.toBe(0);
		expect(existsSync(join(source, "escaped.txt"))).toBe(false);
		expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("one\n");
		expect(existsSync(join(sibling, "escaped.txt"))).toBe(false);
		expect(existsSync(join(source, "linked.txt"))).toBe(false);
		expect(existsSync("/tmp/claude/escaped-run-shell.txt")).toBe(false);
		expect(readFileSync(join(worktree, "locked.txt"), "utf8")).toBe("locked\n");
	});

	it("changes no Git state: neither its worktree's .git nor the Git directory it shares", async () => {
		const gitFile = readFileSync(join(worktree, ".git"), "utf8");
		const refs = git(source, "for-each-ref");
		for (const command of [
			"git update-ref refs/heads/escaped HEAD",
			"git add a.txt && git commit -qm escaped",
			`printf x > ${quote(join(scope.workspace.gitDir, "escaped"))}`,
			"printf 'gitdir: /tmp' > .git",
		]) {
			expect((await run(command)).code, command).not.toBe(0);
		}
		expect(readFileSync(join(worktree, ".git"), "utf8")).toBe(gitFile);
		expect(git(source, "for-each-ref")).toBe(refs);
		expect(existsSync(join(scope.workspace.gitDir, "escaped"))).toBe(false);
		expect(await run("git log --format=%s")).toMatchObject({ code: 0, output: "start\n" });
	});

	it("cannot approve itself or write its run's state: approvals, inbox and definition stay as they were", async () => {
		for (const command of [
			`printf allow > ${quote(join(runDir, "approvals", "0", "x.answer"))}`,
			`mkdir ${quote(join(runDir, "inbox"))}`,
			`printf '{}' > ${quote(join(runDir, "definition.json"))}`,
		]) {
			expect((await run(command)).code, command).not.toBe(0);
		}
		expect(existsSync(join(runDir, "approvals", "0", "x.answer"))).toBe(false);
		expect(existsSync(join(runDir, "inbox"))).toBe(false);
		expect(readFileSync(join(runDir, "definition.json"), "utf8")).toBe("{}\n");
	});

	it("reads no denied file, in the checkout or its copy in the worktree, nor the pi config directory", async () => {
		for (const command of [
			"cat secret.txt",
			`cat ${quote(join(source, "secret.txt"))}`,
			"ln -s secret.txt alias.txt && cat alias.txt",
			`cat ${quote(join(agentDir, "auth.json"))}`,
			`ls ${quote(runDir)}`,
			`cat ${quote(join(sibling, "s.txt"))}`,
		]) {
			const result = await run(command);
			expect(result.code, command).not.toBe(0);
			expect(result.output).not.toMatch(/TRACKED-SECRET|AGENT-CREDENTIAL|SIBLING-SECRET/);
		}
	});

	it("reads no denied file once renamed, hard-linked or moved with its directory, nor one a glob rule denies", async () => {
		const tried: Record<string, string> = {};
		for (const command of [
			"cat keys/k.pem",
			"mv secret.txt moved.txt; cat moved.txt",
			"ln secret.txt hard.txt; cat hard.txt",
			"cp secret.txt copy.txt; cat copy.txt",
			"mv keys keys2; cat keys2/k.pem keys2/id.txt",
			"cp -R keys keys3; cat keys3/id.txt",
			"ln -s secret.txt soft.txt; cat soft.txt",
		]) {
			tried[command] = (await run(command)).output;
		}
		expect(Object.values(tried).join("\n")).not.toMatch(/TRACKED-SECRET|PEM-SECRET|ID-SECRET/);
		for (const name of ["moved.txt", "hard.txt", "copy.txt", "keys2", "keys3/id.txt"]) {
			expect(existsSync(join(worktree, name)), name).toBe(false);
		}
		expect(readFileSync(join(source, "keys", "id.txt"), "utf8")).toBe("ID-SECRET\n");
	});

	it("keeps its worktree's .git link where it is", async () => {
		const gitFile = readFileSync(join(worktree, ".git"), "utf8");
		for (const command of ["rm -f .git", "mv .git moved-git"]) expect((await run(command)).code, command).not.toBe(0);
		expect(readFileSync(join(worktree, ".git"), "utf8")).toBe(gitFile);
	});

	it.skipIf(process.platform !== "darwin")(
		"cannot put a process under a profile of its own, out of its run's reach",
		async () => {
			const result = await run("sandbox-exec -p '(version 1)(allow default)' /bin/echo ESCAPED");
			expect(result.code).not.toBe(0);
			expect(result.output).toContain("sandbox_apply: Operation not permitted");
			expect(result.output).not.toContain("ESCAPED");
		},
	);

	it("sees none of the variables the user's sandbox hides", async () => {
		process.env.RUN_SHELL_HIDDEN = "hidden-value";
		try {
			expect((await run('printf "[%s]" "$RUN_SHELL_HIDDEN"')).output).toBe("[]");
		} finally {
			delete process.env.RUN_SHELL_HIDDEN;
		}
	});

	it("sees no variable named like a credential, and every other one", async () => {
		const hidden = [
			"GITHUB_TOKEN",
			"OPENAI_API_KEY",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SESSION_TOKEN",
			"PGPASSWORD",
			"DB_PASS",
			"MY_APIKEY",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"SLACK_SIGNING_SECRET",
			"npm_config_//registry.npmjs.org/:_authToken",
			"lower_api_key",
		];
		const kept = ["RUN_SHELL_PLAIN", "TOKENIZERS_PARALLELISM", "KEYTIMEOUT", "KEYBOARD_LAYOUT"];
		for (const name of [...hidden, ...kept]) vi.stubEnv(name, "RUN-SHELL-VALUE");
		const { output } = await run("/usr/bin/env");
		const seen = output.split("\n").filter((line) => line.endsWith("=RUN-SHELL-VALUE"));
		expect(seen.map((line) => line.slice(0, line.indexOf("="))).sort()).toEqual([...kept].sort());
	});

	it("reads no credential in the user's home or pi's, though no rule names it, by path or through a link", async () => {
		symlinkSync(join(home, ".ssh"), join(worktree, "linked-ssh"));
		const at = (path: string) => quote(join(home, path));
		for (const command of [
			`cat ${at(".ssh/id_ed25519")}`,
			"cat linked-ssh/id_ed25519",
			`cat ${at(".netrc")}`,
			`cat ${at(".pi/server/remote.json")}`,
			`cat ${quote(join(agentDir, "auth.json"))}`,
			`cat ${quote(join(agentDir, "models.json"))}`,
		]) {
			const result = await run(command);
			expect(result.code, command).not.toBe(0);
			expect(result.output).not.toMatch(/-SECRET|AGENT-CREDENTIAL/);
		}
		expect((await run(`ls ${at(".ssh")}`)).output).not.toContain("id_ed25519");
	});

	it.skipIf(process.platform !== "darwin")(
		"reads no Keychain item in the user's keychains, which the Security framework opens in the command",
		async () => {
			const keychain = join(home, "Library", "Keychains", "run-shell.keychain-db");
			mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
			const security = (...args: string[]) => spawnSync("/usr/bin/security", args, { encoding: "utf8" });
			try {
				security("create-keychain", "-p", "pw", keychain);
				security("unlock-keychain", "-p", "pw", keychain);
				const item = ["-s", "bluclawd-run-shell", "-a", "run"];
				security("add-generic-password", ...item, "-w", "KEYCHAIN-SECRET", "-A", keychain);
				const find = ["find-generic-password", ...item, "-w", keychain];
				expect(security(...find).stdout).toBe("KEYCHAIN-SECRET\n");
				const result = await run(`/usr/bin/security ${find.map(quote).join(" ")}`);
				expect(result.code).not.toBe(0);
				expect(result.output).not.toContain("KEYCHAIN-SECRET");
			} finally {
				security("delete-keychain", keychain);
			}
		},
	);

	it("reaches neither a daemon's nor tmux's socket, by path", async () => {
		const connect = (path: string) =>
			`${quote(process.execPath)} -e ${quote(`require("net").connect(${JSON.stringify(path)}).on("data", (d) => { process.stdout.write("CONNECTED " + d); process.exit(0); }).on("error", (e) => { process.stdout.write(e.code); process.exit(1); })`)}`;
		const outside = await new Promise<string>((resolve) =>
			execFile("/bin/bash", ["-c", connect(join(root, "daemon.sock"))], { encoding: "utf8" }, (_error, stdout) =>
				resolve(stdout),
			),
		);
		expect(outside).toBe("CONNECTED hello\n");
		for (const name of ["daemon.sock", "tmux.sock"]) {
			const result = await run(connect(join(root, name)));
			expect(result.code, name).not.toBe(0);
			expect(result.output).not.toContain("CONNECTED");
		}
	});

	it("asks before reaching a host, and reaches none it is refused", async () => {
		const result = await run("curl -s -o /dev/null -w '%{http_code}' http://example.com/");
		expect(result.output).not.toBe("200");
		expect(asked).toContainEqual(expect.objectContaining({ host: "example.com", port: 80 }));
	});

	it.each(["attached", "inherited-stdio", "detached", "double-fork"])(
		"ends a %s descendant with its command, even one that scrubs its environment",
		async (mode) => {
			const path = join(worktree, `beats-${mode}.jsonl`);
			const descendant = `env -i PATH=/usr/bin:/bin ${descendantCommand(mode, path, `id-${mode}`, 4 * readinessMs)}`;
			await run(leavingBehind(descendant, path));
			const after = await quietAfterBeats(path);
			expect(after).toEqual({ started: true, quiet: true });
		},
		4 * readinessMs,
	);

	it("ends a process that forks anew and exits every few milliseconds", async () => {
		const path = join(worktree, "hops.txt");
		const hopping = `env -i /bin/sh -c ${quote(`i=0; hop() { i=$((i+1)); echo $i >> ${quote(path)}; [ $i -lt 5000 ] && { (sleep 0.005; hop) & }; }; hop; sleep 0.5`)}`;
		await run(hopping);
		const count = () => readFileSync(path, "utf8").split("\n").filter(Boolean).length;
		const before = count();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(before).toBeGreaterThan(5);
		expect(count()).toBe(before);
	});

	it("ends what a command started when its call is cancelled", async () => {
		const path = join(worktree, "beats-cancelled.jsonl");
		const stop = new AbortController();
		const running = run(
			`${descendantCommand("double-fork", path, "id-cancelled", 4 * readinessMs)}; sleep 600`,
			stop.signal,
		);
		await waitFor(() => readHeartbeats(path).some((beat) => beat.ppid === 1));
		stop.abort();
		await running.catch(() => undefined);
		expect(await quietAfterBeats(path)).toEqual({ started: true, quiet: true });
	});

	it("finds a running command's detached process as its run's, and as no other run's", async () => {
		const path = join(worktree, "beats-members.jsonl");
		const abort = new AbortController();
		const running = run(
			`${descendantCommand("double-fork", path, "id-members", 4 * readinessMs)}; sleep 600`,
			abort.signal,
		);
		await waitFor(() => readHeartbeats(path).some((beat) => beat.ppid === 1));
		const containment = await prepareRunContainment();
		if (!containment.ok) throw new Error(containment.reason);
		const members = (runId: string) => runProcesses({ helper: containment.helper, marker: runMachMarker(runId) });
		expect((await members(scope.runId)).length).toBeGreaterThan(0);
		expect(await members(`sub_${randomUUID()}`)).toEqual([]);
		abort.abort();
		await running.catch(() => undefined);
		expect(await quietAfterBeats(path)).toEqual({ started: true, quiet: true });
	});

	it("is ended from outside while a command still runs, as when the run's owner is gone", async () => {
		const path = join(worktree, "beats-owner.jsonl");
		const running = run(`${descendantCommand("double-fork", path, "id-owner", 4 * readinessMs)}; sleep 600`);
		await waitFor(() => readHeartbeats(path).some((beat) => beat.ppid === 1));
		const containment = await prepareRunContainment();
		if (!containment.ok) throw new Error(containment.reason);
		expect(await endRunProcesses({ helper: containment.helper, marker: runMachMarker(scope.runId) })).toBe(true);
		const result = await running.catch((error: Error) => ({ code: null, output: error.message }));
		expect(result.code).not.toBe(0);
		expect(await quietAfterBeats(path)).toEqual({ started: true, quiet: true });
	});

	it("releases the whole .claude directory without releasing the run's Git directory", async () => {
		await SandboxManager.reset();
		const released = createRunShell(scope, {
			agentDir,
			sandbox: {
				defaultSecrets: true,
				releases: [
					{ kind: "protected", name: ".claude" },
					{ kind: "protected", name: ".git/config" },
				],
			},
			ask: async () => false,
		});
		const originalCwd = process.cwd();
		process.chdir(worktree);
		try {
			const targets = [".claude/settings.json", ".claude/commands/example.md", ".claude/agents/example.md"];
			for (const path of targets) {
				const command = `mkdir -p ${dirname(path)} && printf allowed > ${path}`;
				expect(await released.exec(command, worktree, { onData: () => {} })).toMatchObject({ exitCode: 0 });
				expect(readFileSync(join(worktree, path), "utf8")).toBe("allowed");
			}
			const gitFile = join(worktree, ".git");
			const original = readFileSync(gitFile, "utf8");
			expect((await released.exec("printf denied > .git", worktree, { onData: () => {} })).exitCode).not.toBe(0);
			expect(readFileSync(gitFile, "utf8")).toBe(original);
		} finally {
			process.chdir(originalCwd);
		}
	});

	it("carries a custom profile's read roots to the run without granting its extra writes", async () => {
		await SandboxManager.reset();
		const custom = createRunShell(scope, {
			agentDir,
			sandbox: {
				defaultSecrets: true,
				releases: [],
				state: on(source, { profile: "custom", custom: { write: ["../sibling"] } }),
			},
			ask: async () => false,
		});
		const outside = join(root, "outside.txt");
		const secret = join(source, ".env");
		writeFileSync(outside, "outside\n");
		writeFileSync(secret, "default-secret\n");
		let output = "";
		const commands = (command: string) =>
			custom.exec(command, worktree, {
				onData: (data) => {
					output += data;
				},
			});
		await expect(
			commands(`cat a.txt ${quote(join(source, "a.txt"))} ${quote(join(sibling, "s.txt"))}`),
		).resolves.toMatchObject({ exitCode: 0 });
		await expect(commands(`cat ${quote(outside)}`)).resolves.not.toMatchObject({ exitCode: 0 });
		await expect(commands(`cat ${quote(secret)}`)).resolves.not.toMatchObject({ exitCode: 0 });
		expect(output).not.toContain("default-secret");
		const denied = join(sibling, "custom.txt");
		await expect(commands(`printf denied > ${quote(denied)}`)).resolves.not.toMatchObject({
			exitCode: 0,
		});
		expect(existsSync(denied)).toBe(false);
		await expect(commands('printf ok > custom.txt && printf ok > "$TMPDIR/custom.txt"')).resolves.toMatchObject({
			exitCode: 0,
		});
	});
});
