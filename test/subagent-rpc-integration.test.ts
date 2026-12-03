import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { processAlive } from "../daemon/processes.ts";
import {
	conversation,
	DEFAULT_EXTENSIONS,
	FAUX,
	type FauxRequest,
	hasTmux,
	PI_CLI,
	type RealPi,
	startRealPi,
} from "./helpers/real-pi.ts";
import { findRun, reportSeqs, runNamed } from "./helpers/run-files.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const toolResults = (request: FauxRequest) =>
	conversation(request)
		.filter((message) => message.role === "toolResult")
		.map((message) => message.text);

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync(
		"git",
		["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

function write(dir: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");

function setGlobalCheck(real: RealPi, integrationCheck: string): void {
	const settings = JSON.parse(read(real.agentDir, "settings.json"));
	write(real.agentDir, {
		"settings.json": JSON.stringify({ ...settings, subagents: { ...settings.subagents, integrationCheck } }),
	});
}

function fakeGitOutsideTestDir(): string {
	const bin = mkdtempSync(join(tmpdir(), "bc-git-"));
	onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
	const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh\nfor arg; do [ "$arg" = merge-tree ] && { echo 'error: no merge here' >&2; exit 1; }; done\nexec '${realGit}' "$@"\n`,
		{ mode: 0o755 },
	);
	return bin;
}

function gitState(dir: string): string {
	return [
		git(dir, "diff", "--cached"),
		git(dir, "rev-parse", "HEAD"),
		git(dir, "for-each-ref", "refs/heads", "refs/tags", "refs/stash"),
	].join("\n");
}

function repository(dir: string, files: Record<string, string>): void {
	write(dir, files);
	git(dir, "init", "-q");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "start");
}

const SEVEN = "1\n2\n3\n4\n5\n6\n7\n";

const writer = {
	name: "writer",
	description: "Edits files.",
	instructions: "You are the writer role: make the change asked.",
	tools: ["read", "edit", "write"],
};

const integrator = {
	...writer,
	name: "integrator",
	instructions: "Delegate edits and integrate your run's changes.",
	tools: [...writer.tools, "bash", "subagent", "subagent_integrate"],
};

const LINGERER = fileURLToPath(new URL("./fixtures/real-pi/lingerer.ts", import.meta.url));

async function startOrchestrator(
	extensions: string[] = [],
	options?: Parameters<typeof startRealPi>[0],
): Promise<RealPi> {
	vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", [FAUX, ...extensions].join(":"));
	return startRealPi(options);
}

function runOf(real: RealPi, name: string): { dir: string; status: string } | undefined {
	const run = findRun(real.agentDir, name);
	return run && { dir: run.runDir, status: run.record.status };
}

const chainIds = (request: FauxRequest) =>
	toolResults(request).flatMap((text) => /^Chain (chain_\w+):/m.exec(text)?.[1] ?? []);

function scriptProtectedRun(real: RealPi, editorDir = ".idea") {
	repository(real.cwd, { "notes.txt": "original\n" });
	const settings = join(real.agentDir, "settings.json");
	writeFileSync(
		settings,
		JSON.stringify({
			...JSON.parse(readFileSync(settings, "utf8")),
			sandbox: {
				enabled: false,
				releases: {
					[realpathSync(real.cwd)]: [
						{ kind: "protected", name: ".pi" },
						{ kind: "protected", name: ".idea" },
					],
				},
			},
		}),
	);
	real.script("w", [
		{ tool: "write", args: { path: ".pi/notes.txt", content: "project notes\n" } },
		{ tool: "write", args: { path: `${editorDir}/notes.txt`, content: "editor notes\n" } },
		{ tool: "write", args: { path: "notes.txt", content: "updated\n" } },
		{ text: "Updated the notes." },
	]);
	return { tool: "subagent", args: { agent: writer, name: "w", task: "Write." } };
}

describe.skipIf(!hasTmux)("integrating an RPC run's changes", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it("integrates nested changes one worktree at a time", { timeout: piStartsTimeout(4) }, async () => {
		const real = await startOrchestrator();
		pi = real;
		repository(real.cwd, { "original.txt": "original\n" });
		const publish = join(real.cwd, "..", "publish.go");
		const check = 'test "$(cat lead.txt)" = lead && test "$(cat nested.txt)" = edited';
		real.script("main", [
			{ tool: "subagent", args: { agent: integrator, name: "lead", task: "Delegate and integrate one change." } },
			{ tool: "subagent_integrate", args: { agent: "lead" }, until: publish },
			{ text: "Integrated the lead run." },
		]);
		real.script("lead", [
			{ tool: "write", args: { path: "lead.txt", content: "lead\n" } },
			{ tool: "subagent", args: { agent: writer, name: "nested", task: "Edit the lead run's file." } },
			{ tool: "subagent_integrate", args: { agent: "nested", check } },
			{ tool: "subagent", args: { agent: writer, name: "isolated", task: "Make a separate change." } },
			{ text: "Integrated one run." },
		]);
		real.script("nested", [
			{ tool: "read", args: { path: "lead.txt" } },
			{ tool: "write", args: { path: "nested.txt", content: "edited\n" } },
			{ text: "Edited the worktree." },
		]);
		real.script("isolated", [
			{ tool: "write", args: { path: "isolated.txt", content: "isolated\n" } },
			{ text: "Left a separate change." },
		]);
		real.start(["--", "delegate"]);

		const [, before] = await real.waitForRequests("main", 2);
		const report = toolResults(before).join("\n");
		expect(report).toContain("Changes since its baseline: A lead.txt, A nested.txt");
		const lead = runNamed(real.agentDir, "lead").record.cwd;
		const isolated = runNamed(real.agentDir, "isolated").record.cwd;
		const [, observed] = await real.waitForRequests("nested", 3);
		expect(toolResults(observed).at(-1)).toBe("lead\n");
		const [, , , checked] = await real.waitForRequests("lead", 5);
		expect(toolResults(checked).at(-1)).toContain(`Validation: \`${check}\` exited with code 0`);
		expect(toolResults(checked).at(-1)).toContain(` in ${lead}.`);
		expect(read(lead, "nested.txt")).toBe("edited\n");
		expect(read(isolated, "isolated.txt")).toBe("isolated\n");
		expect(existsSync(join(lead, "isolated.txt"))).toBe(false);
		expect(existsSync(join(real.cwd, "nested.txt"))).toBe(false);
		expect(existsSync(join(real.cwd, "lead.txt"))).toBe(false);
		writeFileSync(publish, "");
		const [, , after] = await real.waitForRequests("main", 3);
		expect(toolResults(after).at(-1)).toContain("Integration: applied A lead.txt, A nested.txt");
		expect(read(real.cwd, "nested.txt")).toBe("edited\n");
		expect(existsSync(join(real.cwd, "isolated.txt"))).toBe(false);
	});

	it(
		"asks the user before an RPC orchestrator run integrates a protected path",
		{ timeout: piStartsTimeout(3) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const launch = scriptProtectedRun(real);
			real.script("main", [
				{ tool: "subagent", args: { agent: integrator, name: "lead", task: "Integrate the notes." } },
				{ text: "Done." },
			]);
			real.script("lead", [
				launch,
				{ tool: "subagent_integrate", args: { agent: "w" } },
				{ text: "Finished Integration." },
			]);
			const pane = real.start(["--", "delegate"]);
			await real.waitForRequests("lead", 2);
			const screen = () => real.tmux.capture(pane, 80).join("");
			await waitFor(() => {
				expect(screen().includes("Integrate everything else") || real.requests("lead").length >= 3).toBe(true);
			});
			expect(screen().replace(/\s+/g, "")).toContain("lead←you");
			expect(screen()).toContain(".idea/notes.txt");
			const lead = runNamed(real.agentDir, "lead").record.cwd;
			expect(existsSync(join(lead, ".idea/notes.txt"))).toBe(false);
			expect(read(lead, "notes.txt")).toBe("original\n");
			real.tmux.sendKeys(pane, ["Down", "Down", "Enter"]);

			const [, , result] = await real.waitForRequests("lead", 3);
			expect(toolResults(result).at(-1)).toContain("Integration: applied A .idea/notes.txt, A .pi/notes.txt");
			expect(read(lead, ".idea/notes.txt")).toBe("editor notes\n");
			expect(read(lead, "notes.txt")).toBe("updated\n");
			expect(existsSync(join(real.cwd, ".idea/notes.txt"))).toBe(false);
			expect(read(real.cwd, "notes.txt")).toBe("original\n");
		},
	);

	it("confines a nested configured check without bash", { timeout: piStartsTimeout(3) }, async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi({ extensions: [...DEFAULT_EXTENSIONS, "sandbox"] });
		pi = real;
		const outside = join(real.cwd, "outside.txt");
		const check = `cat notes.txt && printf outside > '${outside}'`;
		repository(real.cwd, {
			"notes.txt": "original\n",
			".pi/settings.json": JSON.stringify({ subagents: { integrationCheck: check } }),
		});
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), sandbox: { enabled: true } }),
		);
		const gate = join(real.cwd, "..", "integrate.go");
		real.script("main", [
			{
				tool: "subagent",
				args: { agent: { ...integrator, disallowedTools: ["bash"] }, name: "lead", task: "Integrate the notes." },
			},
			{ text: "Done." },
		]);
		real.script("lead", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Update the notes." } },
			{ tool: "subagent_integrate", args: { agent: "w", preview: true }, until: gate },
			{ tool: "subagent_integrate", args: { agent: "w" }, expectError: true },
			{ tool: "subagent_integrate", args: { agent: "w", keep: [".env.fixture"] } },
			{ text: "Finished Integration." },
		]);
		real.script("w", [
			{ tool: "write", args: { path: "notes.txt", content: "updated\n" } },
			{ text: "Updated the notes." },
		]);
		real.start(["--approve", "--", "delegate"]);
		await real.waitForRequests("lead", 2);
		write(runNamed(real.agentDir, "w").record.cwd, { ".env.fixture": "synthetic secret fixture\n" });
		writeFileSync(gate, "");
		const [, , , , done] = await real.waitForRequests("lead", 5);
		const [, preview, refused, applied] = toolResults(done);
		expect(preview).toContain(".env.fixture");
		expect(preview).not.toContain("synthetic secret fixture");
		expect(refused).toContain(".env.fixture: default secret");
		expect(applied).toMatch(/^Integration: applied M notes\.txt to /m);
		expect(applied).toContain(`Validation: \`${check}\` exited with code 1`);
		const lead = runNamed(real.agentDir, "lead").record.cwd;
		expect(applied).toContain(`in ${lead}: the combined result fails it.`);
		expect(applied).toContain("Source: project.");
		expect(applied).toContain("Its output:\nupdated");
		expect(read(lead, "notes.txt")).toBe("updated\n");
		expect(existsSync(join(lead, ".env.fixture"))).toBe(false);
		expect(existsSync(outside)).toBe(false);
	});

	it("keeps a completed run available for Integration after the active profile refuses it", async () => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
		const real = await startRealPi({ extensions: [...DEFAULT_EXTENSIONS, "sandbox"] });
		pi = real;
		repository(real.cwd, { "notes.txt": "original\n" });
		const settingsPath = join(real.agentDir, "settings.json");
		writeFileSync(
			settingsPath,
			JSON.stringify({
				...JSON.parse(read(real.agentDir, "settings.json")),
				sandbox: {
					enabled: true,
					profile: "workspace",
				},
			}),
		);
		real.script("w", [
			{ tool: "write", args: { path: "notes.txt", content: "updated\n" } },
			{ text: "Updated the notes." },
		]);
		const integrate = { tool: "subagent_integrate", args: { agent: "w" } };
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ text: "Writer finished." },
			{ ...integrate, expectError: true },
			{ text: "First attempt finished." },
			{ ...integrate, expectError: true },
			{ text: "Second attempt finished." },
			integrate,
			{ text: "Third attempt finished." },
		]);
		const pane = real.start(["--", "delegate"]);
		const screen = () => real.tmux.capture(pane, 80).join("\n");
		await waitFor(() => expect(screen()).toContain("Writer finished."));
		real.tmux.sendKeys(pane, ["/sandbox profile read-only", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Profile: read-only."));
		real.tmux.sendKeys(pane, ["Integrate with the read-only profile", "Enter"]);
		const first = await real.waitForRequests("main", 4);
		expect(toolResults(first[3]).at(-1)).toMatch(/Not integrated: .*read-only profile/);
		expect(read(real.cwd, "notes.txt")).toBe("original\n");
		await waitFor(() => expect(screen()).toContain("First attempt finished."));
		real.tmux.sendKeys(pane, ["/sandbox profile custom", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Profile: custom."));
		real.tmux.sendKeys(pane, ["Integrate with the custom profile", "Enter"]);
		const second = await real.waitForRequests("main", 6);
		expect(toolResults(second[5]).at(-1)).toContain("outside the custom profile's writable area");
		expect(read(real.cwd, "notes.txt")).toBe("original\n");
		await waitFor(() => expect(screen()).toContain("Second attempt finished."));
		real.tmux.sendKeys(pane, ["/sandbox profile workspace", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Profile: workspace."));
		real.tmux.sendKeys(pane, ["Integrate the completed run", "Enter"]);
		const third = await real.waitForRequests("main", 8);
		expect(toolResults(third[7]).at(-1)).toContain("Integration: applied M notes.txt");
		expect(read(real.cwd, "notes.txt")).toBe("updated\n");
	});

	it("refuses an Integration when the run's worktree changes during approval", async () => {
		const real = await startOrchestrator();
		pi = real;
		real.script("main", [
			scriptProtectedRun(real),
			{ tool: "subagent_integrate", args: { agent: "w" }, expectError: true },
			{ text: "done" },
		]);
		const pane = real.start(["--", "delegate"]);
		await waitFor(() => expect(real.tmux.capture(pane, 80).join("\n")).toContain("Integrate everything else"));
		const run = findRun(real.agentDir, "w");
		if (!run) throw new Error("Expected the run awaiting Integration");
		write(run.record.cwd, { ".pi/notes.txt": "changed while awaiting approval\n" });
		real.tmux.sendKeys(pane, ["Down", "Down", "Enter"]);

		const main = await real.waitForRequests("main", 3);
		expect(toolResults(main[2])[1]).toMatch(/^Not integrated: .*worktree changed/m);
		expect(read(real.cwd, "notes.txt")).toBe("original\n");
		expect(existsSync(join(real.cwd, ".pi/notes.txt"))).toBe(false);
	});

	it("uses the checkout's case sensitivity when listing protected paths", async () => {
		const real = await startOrchestrator();
		pi = real;
		const launch = scriptProtectedRun(real, ".IDEA");
		const foldsCase = existsSync(join(real.cwd, "NOTES.txt"));
		real.script("main", [
			launch,
			{ tool: "subagent_integrate", args: { agent: "w", preview: true } },
			{ text: "done" },
		]);
		real.start(["--", "delegate"]);
		const main = await real.waitForRequests("main", 3);
		const protectedLine = toolResults(main[2])[1]
			?.split("\n")
			.find((line) => line.startsWith("Protected paths"));
		expect(protectedLine).toBe(
			`Protected paths requiring approval: ${foldsCase ? ".IDEA/notes.txt, " : ""}.pi/notes.txt`,
		);
	});

	it.each([
		{ choice: "Integrate nothing", keys: [], ordinary: false, protected: false },
		{ choice: "Integrate everything else", keys: ["Down"], ordinary: true, protected: false },
		{ choice: "Integrate everything", keys: ["Down", "Down"], ordinary: true, protected: true },
		{ choice: "Escape", keys: ["Escape"], ordinary: false, protected: false },
	])("asks before applying protected changes and honors $choice", async ({ keys, ordinary, protected: include }) => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		const launch = scriptProtectedRun(real);
		real.script("main", [
			launch,
			{ tool: "subagent_integrate", args: { agent: "w", preview: true } },
			{ tool: "subagent_integrate", args: { agent: "w" } },
			{ text: "done" },
		]);
		const pane = real.start(["--", "delegate"]);
		const screen = () => real.tmux.capture(pane, 80).join("\n");
		await waitFor(() => {
			expect(screen().includes("Integrate everything else") || real.requests("main").length === 4).toBe(true);
		});
		expect(existsSync(join(repo, ".pi/notes.txt"))).toBe(false);
		expect(read(repo, "notes.txt")).toBe("original\n");
		expect(screen()).toContain(".pi/notes.txt");
		expect(screen()).toContain(".idea/notes.txt");
		real.tmux.sendKeys(pane, keys.includes("Escape") ? keys : [...keys, "Enter"]);

		const main = await real.waitForRequests("main", 4);
		const [, preview, applied] = toolResults(main[3]);
		expect(preview).toContain("Protected paths requiring approval: .idea/notes.txt, .pi/notes.txt");
		expect(read(repo, "notes.txt")).toBe(ordinary ? "updated\n" : "original\n");
		expect(existsSync(join(repo, ".pi/notes.txt"))).toBe(include);
		expect(existsSync(join(repo, ".idea/notes.txt"))).toBe(include);
		if (include)
			expect(applied).toMatch(/^Integration: applied A \.idea\/notes\.txt, A \.pi\/notes\.txt, M notes\.txt to /m);
		else {
			expect(applied).toContain("Skipped protected paths: .idea/notes.txt, .pi/notes.txt");
			expect(applied).toMatch(ordinary ? /^Integration: applied M notes\.txt to /m : /^Integration cancelled\./m);
		}
	});

	it.each([
		["print", ["-p"]],
		["json", ["--mode", "json"]],
	])("reports the protected paths skipped in %s mode", async (_mode, args) => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		const launch = scriptProtectedRun(real);
		real.script("main", [
			launch,
			{ text: "Ready to integrate." },
			{ tool: "subagent_integrate", args: { agent: "w" } },
			{ text: "done" },
		]);
		const pane = real.start(["--", "delegate"]);
		await waitFor(() => expect(real.tmux.capture(pane, 20).join("\n")).toContain("Ready to integrate."));
		const sessionFile = await waitFor(async () => {
			const session = (await real.rows()).find((row) => row.pane === pane)?.sessionFile;
			if (!session) throw new Error("The orchestrator has no session file yet.");
			return session;
		});
		const panePid = spawnSync(
			"tmux",
			["-S", real.tmux.socket, "display-message", "-p", "-t", `=${pane}:`, "#{pane_pid}"],
			{
				encoding: "utf8",
			},
		);
		const pid = Number(panePid.stdout.trim());
		if (panePid.status !== 0 || !Number.isInteger(pid) || pid <= 1)
			throw new Error("Could not find the orchestrator PID");
		real.tmux.hangUpAsQuit(pane);
		await waitFor(() => expect(processAlive(pid)).toBe(false));
		write(repo, { ".pi/notes.txt": "local notes\n" });
		const run = spawnSync(
			process.execPath,
			[PI_CLI, "--model", "faux/faux-1", "--session", sessionFile, ...args, "integrate"],
			{
				cwd: repo,
				encoding: "utf8",
				timeout: piStartsTimeout(1),
			},
		);
		expect(run.status, run.stderr).toBe(0);

		const main = real.requests("main");
		expect(main, run.stderr).toHaveLength(4);
		const [, applied] = toolResults(main[3]);
		expect(read(repo, "notes.txt")).toBe("updated\n");
		expect(read(repo, ".pi/notes.txt")).toBe("local notes\n");
		expect(existsSync(join(repo, ".idea/notes.txt"))).toBe(false);
		expect(applied).toMatch(/^Integration: applied M notes\.txt to /m);
		expect(applied).toContain("Skipped protected paths: .idea/notes.txt, .pi/notes.txt");
	});

	it("can integrate previously skipped protected paths without reapplying ordinary changes", async () => {
		const real = await startOrchestrator();
		pi = real;
		const launch = scriptProtectedRun(real);
		const integrate = { tool: "subagent_integrate", args: { agent: "w" } };
		real.script("main", [
			launch,
			integrate,
			{ text: "Integrated the rest." },
			integrate,
			{ text: "Integrated all." },
		]);
		const pane = real.start(["--", "delegate"]);
		const screen = () => real.tmux.capture(pane, 80).join("\n");
		await waitFor(() => expect(screen()).toContain("Integrate everything else"));
		real.tmux.sendKeys(pane, ["Down", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Integrated the rest."));
		write(real.cwd, { "notes.txt": "edited after Integration\n" });

		real.tmux.sendKeys(pane, ["Integrate the skipped paths", "Enter"]);
		await waitFor(() => expect(screen()).toContain("Integrate everything else"));
		real.tmux.sendKeys(pane, ["Down", "Down", "Enter"]);

		const main = await real.waitForRequests("main", 5);
		const applied = toolResults(main[4]).at(-1);
		expect(applied).toMatch(/^Integration: applied A \.idea\/notes\.txt, A \.pi\/notes\.txt to /m);
		expect(read(real.cwd, ".pi/notes.txt")).toBe("project notes\n");
		expect(read(real.cwd, "notes.txt")).toBe("edited after Integration\n");
	});

	it("applies only the run's changes onto the checkout as it is now, keeps every edit made meanwhile, and runs the check given", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN, "b.txt": "bee\n", "c.txt": "cee\n" });
		write(repo, { "b.txt": "bee local\n", "u.txt": "untracked\n" });
		const gate = join(repo, "..", "edited");
		const check = "grep -q '^2 parent$' a.txt && grep -q '^6 child$' a.txt && test -f d.txt";
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Edit." } },
			{ tool: "subagent_integrate", args: { agent: "w", preview: true } },
			{ tool: "subagent_integrate", args: { agent: "w", check } },
			{ tool: "subagent_integrate", args: { agent: "w" } },
			{ text: "done" },
		]);
		real.script("w", [
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "6\n", newText: "6 child\n" }] }, until: gate },
			{ tool: "edit", args: { path: "c.txt", edits: [{ oldText: "cee", newText: "cee child" }] } },
			{ tool: "write", args: { path: "n.txt", content: "new\n" } },
			{ text: "Edited; every test passes." },
		]);
		real.start(["--", "delegate"]);
		await waitFor(() => expect(real.requests("w").length).toBeGreaterThan(0));
		write(repo, { "a.txt": SEVEN.replace("2\n", "2 parent\n"), "d.txt": "dee\n", "b.txt": "bee\n" });
		const before = gitState(repo);
		writeFileSync(gate, "");

		const main = await real.waitForRequests("main", 5);
		const [, preview, applied, again] = toolResults(main[4]);

		expect(preview).toMatch(/^Changes of the run since its baseline: M a\.txt, M c\.txt, A n\.txt$/m);
		expect(preview).toContain("+6 child");
		expect(preview).not.toMatch(/b\.txt|u\.txt|bee local/);
		expect(preview).toMatch(/^Your checkout changed since its baseline in: M a\.txt$/m);

		expect(applied).toMatch(/^Integration: applied M a\.txt, M c\.txt, A n\.txt to /m);
		expect(applied).toMatch(/^Merged with your changes since its baseline: a\.txt$/m);
		expect(applied).toMatch(/^Run: completed/m);
		expect(applied).toContain(`Validation: \`${check}\` exited with code 0`);
		expect(again).toMatch(/^Nothing to integrate: .* already integrated/m);

		expect(read(repo, "a.txt")).toBe(SEVEN.replace("2\n", "2 parent\n").replace("6\n", "6 child\n"));
		expect(read(repo, "b.txt")).toBe("bee\n");
		expect(read(repo, "c.txt")).toBe("cee child\n");
		expect(read(repo, "d.txt")).toBe("dee\n");
		expect(read(repo, "n.txt")).toBe("new\n");
		expect(read(repo, "u.txt")).toBe("untracked\n");
		expect(gitState(repo)).toBe(before);
		const worktree = /^Its worktree (.+) is kept\.$/m.exec(applied)?.[1];
		expect(worktree && read(worktree, "n.txt")).toBe("new\n");
	});

	it("integrates two runs side by side one after the other, and reports a check the combined result fails apart from their outcomes", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN });
		const check = 'test "$(grep -c edited a.txt)" -lt 2';
		real.script("main", [
			{
				tool: "subagent",
				args: {
					tasks: [
						{ agent: writer, name: "left", task: "Edit line 2.", paths: ["a.txt"] },
						{ agent: writer, name: "right", task: "Edit line 6.", paths: ["right.txt"] },
					],
				},
			},
			{
				calls: [
					{ tool: "subagent_integrate", args: { agent: "left", check } },
					{ tool: "subagent_integrate", args: { agent: "right", check } },
				],
			},
			{ text: "done" },
		]);
		real.script("left", [
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "2\n", newText: "2 edited\n" }] } },
			{ text: "Done; the check passes." },
		]);
		real.script("right", [
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "6\n", newText: "6 edited\n" }] } },
			{ text: "Done; the check passes." },
		]);
		real.start(["--", "delegate"]);
		await waitFor(() => expect(real.requests("left").length).toBeGreaterThan(0));
		await waitFor(() => expect(real.requests("right").length).toBeGreaterThan(0));

		const main = await real.waitForRequests("main", 3);
		const results = toolResults(main[2]).slice(1);
		expect(results).toHaveLength(2);
		for (const text of results) {
			expect(text).toMatch(/^Integration: applied M a\.txt to /m);
			expect(text).toMatch(/^Run: completed/m);
		}
		expect(results.filter((text) => text.includes("Outside the declared paths: a.txt"))).toHaveLength(1);
		const passed = results.filter((text) => text.includes(`\`${check}\` exited with code 0`));
		const failed = results.filter((text) => text.includes(`\`${check}\` exited with code 1`));
		expect([passed.length, failed.length]).toEqual([1, 1]);
		expect(failed[0]).toMatch(/^Merged with your changes since its baseline: a\.txt$/m);
		expect(failed[0]).toContain("the combined result fails it. The applied changes stay");
		expect(read(repo, "a.txt")).toBe(SEVEN.replace("2\n", "2 edited\n").replace("6\n", "6 edited\n"));
	});

	it("applies nothing when a change conflicts, and applies the rest once the orchestrator resolved it in its checkout", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN });
		const gate = join(repo, "..", "edited");
		const looked = join(repo, "..", "looked");
		const resolved = SEVEN.replace("4\n", "4 user and run\n");
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Edit." } },
			{ tool: "subagent_integrate", args: { agent: "w" }, expectError: true },
			{ tool: "write", args: { path: "a.txt", content: resolved }, until: looked },
			{ tool: "subagent_integrate", args: { agent: "w", keep: ["a.txt"] } },
			{ text: "done" },
		]);
		real.script("w", [
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "4\n", newText: "4 run\n" }] }, until: gate },
			{ tool: "write", args: { path: "n.txt", content: "new\n" } },
			{ text: "Edited." },
		]);
		real.start(["--", "delegate"]);
		await waitFor(() => expect(real.requests("w").length).toBeGreaterThan(0));
		write(repo, { "a.txt": SEVEN.replace("4\n", "4 user\n") });
		const before = gitState(repo);
		writeFileSync(gate, "");

		const main = await real.waitForRequests("main", 3);
		const refused = toolResults(main[2])[1];
		expect(refused).toMatch(/^Not integrated: nothing of .* was applied, and your checkout .* is as it was\.$/m);
		expect(refused).toMatch(/^- a\.txt: .*CONFLICT|^- a\.txt: .*conflict/im);
		expect(refused).toContain("ask them, and do not choose");
		expect(read(repo, "a.txt")).toBe(SEVEN.replace("4\n", "4 user\n"));
		expect(existsSync(join(repo, "n.txt"))).toBe(false);
		writeFileSync(looked, "");

		const done = await real.waitForRequests("main", 5);
		const applied = toolResults(done[4])[3];
		expect(applied).toMatch(/^Integration: applied A n\.txt to /m);
		expect(applied).toMatch(/^Kept as in your checkout: a\.txt$/m);
		expect(read(repo, "a.txt")).toBe(resolved);
		expect(read(repo, "n.txt")).toBe("new\n");
		expect(gitState(repo)).toBe(before);
	});

	it("refuses a run that reported while its processes still run, one stopping, and one stopped, then takes the first once it settled", async () => {
		const real = await startOrchestrator([LINGERER]);
		pi = real;
		const repo = real.cwd;
		repository(repo, { ".gitignore": "lingerer.pid\n", "a.txt": SEVEN });
		const reported = join(repo, "..", "reported");
		const settled = join(repo, "..", "settled");
		const finishShutdown = join(real.agentDir, "finish-shutdown-w1");
		writeFileSync(`${finishShutdown}.hold`, "");
		const launch = (name: string) => ({
			tool: "subagent",
			args: { agent: writer, name, task: "Write.", background: true },
		});
		real.script("main", [
			{ calls: [launch("w1"), launch("w2")] },
			{ tool: "subagent_integrate", args: { agent: "w1" }, until: reported, expectError: true },
			{
				calls: [
					{ tool: "subagent_stop", args: { agent: "w2" } },
					{ tool: "subagent_integrate", args: { agent: "w2" } },
				],
				expectError: true,
			},
			{ tool: "subagent_integrate", args: { agent: "w2" }, expectError: true },
			{ tool: "subagent_integrate", args: { agent: "w1" }, until: settled },
			{ text: "done" },
			{ text: "done" },
		]);
		real.script("w1", [{ tool: "write", args: { path: "one.txt", content: "one\n" } }, { text: "Wrote." }]);
		real.script("w2", [
			{ tool: "write", args: { path: "two.txt", content: "two\n" } },
			{ text: "Never.", until: join(repo, "..", "never") },
		]);
		real.start(["--", "delegate"]);
		await waitFor(() => expect(real.requests("w1").length).toBeGreaterThan(0));
		await waitFor(() => expect(real.requests("w2").length).toBeGreaterThan(1));
		await waitFor(() => {
			const dir = runOf(real, "w1")?.dir;
			return dir !== undefined && reportSeqs(dir).length > 0;
		});
		expect(runOf(real, "w1")?.status).toBe("running");
		writeFileSync(reported, "");

		try {
			await real.waitForRequests("main", 5);
		} finally {
			writeFileSync(finishShutdown, "");
		}
		await waitFor(() => expect(runOf(real, "w1")?.status).toBe("closed"));
		writeFileSync(settled, "");
		await waitFor(() => expect(real.requests("main").length).toBeGreaterThanOrEqual(6));
		const results = toolResults(real.requests("main")[5]);
		const [early, stopped, stopping, cancelled, late] = results.slice(2);
		expect(early).toMatch(/^Not integrated: "w1" \(sub_[\w-]+\) is still running/);
		expect(stopped).toMatch(/^Stopped "w2"/);
		expect(stopping).toMatch(
			/^Not integrated: "w2" \(sub_[\w-]+\) (is still stopping|ended cancelled .*not ready to integrate)/s,
		);
		expect(cancelled).toMatch(/^Not integrated: "w2" \(sub_[\w-]+\) ended cancelled .*not ready to integrate/s);
		expect(late).toMatch(/^Integration: applied A one\.txt to /m);
		expect(read(repo, "one.txt")).toBe("one\n");
		expect(existsSync(join(repo, "two.txt"))).toBe(false);
	});

	it(
		"integrates a chain once every step completed, a halted one only as it is with halted: true, never a step on its own",
		{ timeout: piStartsTimeout(4) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const repo = real.cwd;
			repository(repo, { "a.txt": SEVEN });
			const chain = (worker: string, reviewer: string) => ({
				tool: "subagent",
				args: {
					chain: [
						{ agent: writer, name: worker, task: "Write." },
						{ agent: "reviewer", name: reviewer, task: "Review." },
					],
				},
			});
			real.script("main", [chain("hw", "hrev"), chain("cw", "crev"), { text: "two chains" }]);
			real.script("hw", [{ tool: "write", args: { path: "halted.txt", content: "halted\n" } }, { text: "Wrote." }]);
			real.script("hrev", [{ text: "Half a review.", error: "the faux provider broke" }]);
			real.script("cw", [{ tool: "write", args: { path: "done.txt", content: "done\n" } }, { text: "Wrote." }]);
			real.script("crev", [{ text: "Looks right." }]);
			const pane = real.start(["--", "delegate"]);
			for (const step of ["hw", "hrev", "cw", "crev"]) {
				await waitFor(() => expect(real.requests(step).length).toBeGreaterThan(0));
			}
			const first = await real.waitForRequests("main", 3);
			const [halted, completed] = chainIds(first[2]);
			expect([halted, completed].every(Boolean)).toBe(true);

			real.script("main", [
				chain("hw", "hrev"),
				chain("cw", "crev"),
				{ text: "two chains" },
				{
					calls: [
						{ tool: "subagent_integrate", args: { agent: halted } },
						{ tool: "subagent_integrate", args: { agent: "cw" } },
						{ tool: "subagent_integrate", args: { agent: "hw", halted: true } },
					],
					expectError: true,
				},
				{ tool: "subagent_integrate", args: { agent: completed, halted: true } },
				{ tool: "subagent_integrate", args: { agent: halted, halted: true } },
				{ text: "done" },
			]);
			real.tmux.sendKeys(pane, ["integrate", "Enter"]);
			const main = await real.waitForRequests("main", 7);
			const [refusedHalted, refusedStep, refusedHaltedStep, applied, appliedHalted] = toolResults(main[6]).slice(2);
			expect(refusedHalted).toMatch(new RegExp(`^Not integrated: chain ${halted} halted \\(chain\\[1\\] failed\\)`));
			expect(refusedHalted).toContain(`subagent_integrate "${halted}" with halted: true`);
			expect(refusedStep).toMatch(new RegExp(`is a step of chain ${completed}: integrate the chain`));
			expect(refusedHaltedStep).toMatch(
				new RegExp(`^"hw" \\(sub_[\\w-]+\\) is a step of chain ${halted}, which halted`),
			);
			expect(refusedHaltedStep).toContain(`subagent_integrate "${halted}" with halted: true`);
			expect(applied).toMatch(/^Integration: applied A done\.txt to /m);
			expect(applied).toMatch(new RegExp(`^Run: chain ${completed}, 2 steps, every one completed`, "m"));
			expect(read(repo, "done.txt")).toBe("done\n");
			expect(appliedHalted).toMatch(/^Integration: applied A halted\.txt to /m);
			expect(appliedHalted).toMatch(
				new RegExp(
					`^Run: chain ${halted}, halted, integrated as it is at your request: chain\\[0\\] "hw" completed; chain\\[1\\] "hrev" failed\\.`,
					"m",
				),
			);
			expect(read(repo, "halted.txt")).toBe("halted\n");
		},
	);

	it("writes nothing the orchestrator's deny rules forbid now, or through a link in its checkout", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN });
		const outside = join(repo, "..", "outside");
		mkdirSync(outside);
		const gate = join(repo, "..", "changed");
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: { agent: "w" }, until: gate, expectError: true },
			{ tool: "subagent_integrate", args: { agent: "w", keep: ["locked.txt", "lib/x.txt"] } },
			{ text: "done" },
		]);
		real.script("w", [
			{
				calls: [
					{ tool: "write", args: { path: "locked.txt", content: "locked\n" } },
					{ tool: "write", args: { path: "lib/x.txt", content: "x\n" } },
					{ tool: "write", args: { path: "free.txt", content: "free\n" } },
				],
			},
			{ text: "Wrote." },
		]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		const settings = join(real.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), permissions: { deny: ["Edit(locked.txt)"] } }),
		);
		symlinkSync(outside, join(repo, "lib"));
		writeFileSync(gate, "");

		const main = await real.waitForRequests("main", 4);
		const [, refused, applied] = toolResults(main[3]);
		expect(refused).toMatch(/^Not integrated: nothing of .* was applied/);
		expect(refused).toMatch(/^- locked\.txt: Blocked by permission rule \(deny\): Edit\(locked\.txt\)/m);
		expect(refused).toMatch(/^- lib\/x\.txt: .*lib is a link in your checkout/m);
		expect(readdirSync(outside)).toEqual([]);
		expect(existsSync(join(repo, "locked.txt"))).toBe(false);
		expect(applied).toMatch(/^Integration: applied A free\.txt to /m);
		expect(applied).toMatch(/^Kept as in your checkout: locked\.txt, lib\/x\.txt$/m);
		expect(read(repo, "free.txt")).toBe("free\n");
		expect(readdirSync(outside)).toEqual([]);
		expect(existsSync(join(repo, "locked.txt"))).toBe(false);
	});

	it(
		"runs the check after pi's shellCommandPrefix, as its bash does, and holds it to deny rules as the model wrote it",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const repo = real.cwd;
			repository(repo, { "a.txt": SEVEN });
			const gate = join(repo, "..", "prefixed");
			const check = 'test "$PFX" = applied';
			real.script("main", [
				{ tool: "subagent", args: { agent: writer, name: "w1", task: "Write." } },
				{ tool: "subagent_integrate", args: { agent: "w1", check } },
				{ tool: "subagent", args: { agent: writer, name: "w2", task: "Write." }, until: gate },
				{ tool: "subagent_integrate", args: { agent: "w2", check } },
				{ text: "done" },
			]);
			real.script("w1", [{ tool: "write", args: { path: "one.txt", content: "1\n" } }, { text: "Wrote." }]);
			real.script("w2", [{ tool: "write", args: { path: "two.txt", content: "2\n" } }, { text: "Wrote." }]);
			real.start(["--", "delegate"]);
			await real.waitForRequests("main", 3);
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({
					...JSON.parse(readFileSync(settings, "utf8")),
					shellCommandPrefix: "export PFX=applied",
					permissions: { deny: ["Bash(export *)"] },
				}),
			);
			writeFileSync(gate, "");

			const main = await real.waitForRequests("main", 5);
			const [, without, , prefixed] = toolResults(main[4]);
			expect(without).toContain(`Validation: \`${check}\` exited with code 1`);
			expect(prefixed).toContain(`Validation: \`${check}\` exited with code 0`);
		},
	);

	it("refuses a call's check without bash and does not run the configured check in its place", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN });
		setGlobalCheck(real, "touch configured");
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: { agent: "w", check: "touch checked" } },
			{ text: "done" },
		]);
		real.script("w", [{ tool: "write", args: { path: "n.txt", content: "new\n" } }, { text: "Wrote." }]);
		real.start(["--exclude-tools", "bash", "--", "delegate"]);

		const main = await real.waitForRequests("main", 3);
		const applied = toolResults(main[2])[1];
		expect(applied).toMatch(/^Integration: applied A n\.txt to /m);
		expect(applied).toMatch(/^Validation: `touch checked` did not run: your bash tool is not active/m);
		expect(existsSync(join(repo, "checked"))).toBe(false);
		expect(existsSync(join(repo, "configured"))).toBe(false);
	});

	it("runs a global Integration check even when the orchestrator has no bash", async () => {
		const real = await startOrchestrator();
		pi = real;
		repository(real.cwd, { "a.txt": SEVEN });
		const check = "cat n.txt";
		setGlobalCheck(real, check);
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: { agent: "w" } },
			{ text: "done" },
		]);
		real.script("w", [{ tool: "write", args: { path: "n.txt", content: "new\n" } }, { text: "Wrote." }]);
		real.start(["--exclude-tools", "bash", "--", "delegate"]);

		const main = await real.waitForRequests("main", 3);
		const applied = toolResults(main[2])[1];
		expect(applied).toContain(`Validation: \`${check}\` exited with code 0`);
		expect(applied).toContain("Source: global.");
		expect(applied).toContain("Its output:\nnew");
	});

	it("refuses blank call checks before applying changes", async () => {
		const real = await startOrchestrator();
		pi = real;
		repository(real.cwd, { "a.txt": SEVEN });
		setGlobalCheck(real, "cat n.txt");
		const retry = join(real.cwd, "..", "retry.go");
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: { agent: "w", check: "" }, expectError: true },
			{ tool: "subagent_integrate", args: { agent: "w", check: " \t" }, expectError: true },
			{ tool: "subagent_integrate", args: { agent: "w" }, until: retry },
			{ text: "Done." },
		]);
		real.script("w", [{ tool: "write", args: { path: "n.txt", content: "new\n" } }, { text: "Wrote." }]);
		real.start(["--", "delegate"]);

		const main = await real.waitForRequests("main", 4);
		const [, empty, whitespace] = toolResults(main[3]);
		expect(empty).toContain('"check" must be a non-empty shell command');
		expect(whitespace).toContain('"check" must be a non-empty shell command');
		expect(existsSync(join(real.cwd, "n.txt"))).toBe(false);
		writeFileSync(retry, "");
		const done = await real.waitForRequests("main", 5);
		expect(toolResults(done[4]).at(-1)).toContain("Validation: `cat n.txt` exited with code 0");
	});

	it.each([
		{ origin: "project", trust: "--approve", check: "printf project", output: "project" },
		{ origin: "global", trust: "--no-approve", check: "printf global", output: "global" },
		{ origin: "call", trust: "--approve", check: "printf explicit", output: "explicit" },
	])("uses the $origin Integration check with $trust", async ({ origin, trust, check, output }) => {
		const real = await startOrchestrator();
		pi = real;
		setGlobalCheck(real, "printf global");
		repository(real.cwd, {
			".pi/settings.json": JSON.stringify({ subagents: { integrationCheck: "printf project" } }),
		});
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: origin === "call" ? { agent: "w", check } : { agent: "w" } },
			{ text: "done" },
		]);
		real.script("w", [{ tool: "write", args: { path: "n.txt", content: "new\n" } }, { text: "Wrote." }]);
		real.start([trust, "--", "delegate"]);

		const main = await real.waitForRequests("main", 3);
		const applied = toolResults(main[2])[1];
		expect(applied).toContain(`Validation: \`${check}\` exited with code 0`);
		expect(applied).toContain(`Source: ${origin}.`);
		expect(applied).toContain(`Its output:\n${output}`);
	});

	it("warns once about an invalid configured check and still applies the changes", async () => {
		const real = await startOrchestrator();
		pi = real;
		setGlobalCheck(real, " \t");
		repository(real.cwd, { "a.txt": SEVEN });
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Write." } },
			{ tool: "subagent_integrate", args: { agent: "w" } },
			{ text: "done" },
		]);
		real.script("w", [{ tool: "write", args: { path: "n.txt", content: "new\n" } }, { text: "Wrote." }]);
		const run = spawnSync(process.execPath, [PI_CLI, "--model", "faux/faux-1", "-p", "--", "Delegate."], {
			cwd: real.cwd,
			encoding: "utf8",
			timeout: piStartsTimeout(2),
		});

		expect(run.status, run.stderr).toBe(0);
		const warnings = run.stderr.match(/Global subagents\.integrationCheck must be a non-empty shell command\./g);
		expect(warnings).toHaveLength(1);
		const [, , integrated] = real.requests("main");
		expect(toolResults(integrated)[1]).toContain("Validation: none ran");
		expect(read(real.cwd, "n.txt")).toBe("new\n");
	});

	it("reports that Git could not merge when its merge step gives no tree, and applies nothing", async () => {
		const real = await startOrchestrator();
		pi = real;
		const repo = real.cwd;
		repository(repo, { "a.txt": SEVEN });
		vi.stubEnv("PATH", `${fakeGitOutsideTestDir()}:${process.env.PATH}`);
		const before = gitState(repo);
		real.script("main", [
			{ tool: "subagent", args: { agent: writer, name: "w", task: "Edit." } },
			{ tool: "subagent_integrate", args: { agent: "w" }, expectError: true },
			{ text: "done" },
		]);
		real.script("w", [
			{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "4\n", newText: "4 run\n" }] } },
			{ tool: "write", args: { path: "n.txt", content: "new\n" } },
			{ text: "Edited." },
		]);
		real.start(["--", "delegate"]);

		const main = await real.waitForRequests("main", 3);
		expect(toolResults(main[2])[1]).toBe(
			"Not integrated: Git could not merge (error: no merge here). Nothing more was applied.",
		);
		expect(read(repo, "a.txt")).toBe(SEVEN);
		expect(existsSync(join(repo, "n.txt"))).toBe(false);
		expect(gitState(repo)).toBe(before);
	});

	it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
		"integrates a run whose shell is contained once none of its commands' processes runs",
		async () => {
			const real = await startOrchestrator([], {
				extensions: [...DEFAULT_EXTENSIONS, "sandbox", "background-bash"],
			});
			pi = real;
			const repo = real.cwd;
			const settings = join(real.agentDir, "settings.json");
			writeFileSync(
				settings,
				JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), sandbox: { enabled: true } }),
			);
			repository(repo, { "a.txt": SEVEN });
			const outside = join(repo, "escaped.txt");
			real.script("main", [
				{ tool: "subagent", args: { agent: "general-purpose", name: "gp", task: "Make it." } },
				{ tool: "subagent_integrate", args: { agent: "gp", check: "cat made.txt" } },
				{ text: "done" },
			]);
			real.script("gp", [
				{
					tool: "bash",
					args: { command: `printf escaped > '${outside.replaceAll("'", "'\\''")}'` },
					expectError: true,
				},
				{ tool: "bash", args: { command: "printf made > made.txt" } },
				{ text: "Made it." },
			]);
			real.start(["--", "delegate"]);
			const main = await real.waitForRequests("main", 3);
			const applied = toolResults(main[2])[1];
			expect(toolResults(real.requests("gp")[1])[0]).toMatch(/Command exited with code [1-9]/);
			expect(existsSync(outside)).toBe(false);
			expect(applied).toMatch(/^Integration: applied A made\.txt to /m);
			expect(applied).toMatch(/^Validation: `cat made\.txt` exited with code 0 .*\nIts output:\nmade$/m);
			expect(read(repo, "made.txt")).toBe("made");
		},
	);
});
