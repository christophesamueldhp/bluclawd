import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	conversation,
	FAUX,
	type FauxRequest,
	hasTmux,
	type RealPi,
	startRealPi,
	systemPrompt,
	toolNames,
} from "./helpers/real-pi.ts";
import { definitionOf, runDirOf, runNamed } from "./helpers/run-files.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";
import { waitFor } from "./helpers/wait-for.ts";

const lastToolResult = (request: FauxRequest) =>
	conversation(request)
		.filter((message) => message.role === "toolResult")
		.at(-1);

function role(
	dir: string,
	name: string,
	body: string,
	sub = join(".pi", "agents"),
	extra: string[] = ["tools: read"],
): void {
	mkdirSync(join(dir, sub), { recursive: true });
	writeFileSync(
		join(dir, sub, `${name}.md`),
		["---", `name: ${name}`, `description: ${body}`, ...extra, "---", body].join("\n"),
	);
}

async function startOrchestrator(): Promise<RealPi> {
	vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
	return startRealPi();
}

describe.skipIf(!hasTmux)("an RPC run's directory and role", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it(
		"inherits web tools and tool search while leaving session tools at the root",
		{ timeout: piStartsTimeout(2) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const real = await startRealPi({ extensions: ["subagents", "web", "background-bash", "memory"] });
			pi = real;
			const agent = { name: "researcher", description: "Researches.", instructions: "Survey your tools." };
			real.script("main", [
				{ tool: "subagent", args: { agent, name: "research", task: "Survey your tools." } },
				{ text: "done" },
			]);
			real.script("research", [{ text: "Surveyed." }]);
			real.start([
				"--tools",
				"read,websearch,webfetch,tool_search,subagent,schedule_wakeup,monitor,memory",
				"--",
				"delegate",
			]);
			const [root] = await real.waitForRequests("main", 2);
			expect(toolNames(root)).toEqual(
				expect.arrayContaining(["websearch", "webfetch", "tool_search", "schedule_wakeup", "monitor", "memory"]),
			);
			expect(toolNames(real.requests("research")[0])).toEqual([
				"read",
				"subagent",
				"subagent_message",
				"tool_search",
				"webfetch",
				"websearch",
			]);
		},
	);

	it(
		"applies saved and inline tool exclusions down the tree and warns once per role",
		{ timeout: piStartsTimeout(4) },
		async () => {
			vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", FAUX);
			const real = await startRealPi({ extensions: ["subagents", "web"] });
			pi = real;
			role(real.agentDir, "researcher", "Research and delegate.", "agents", ["disallowedTools: websearch, write"]);
			const launch = (name: string) => ({
				tool: "subagent",
				args: { agent: "researcher", name, task: "Research." },
			});
			const leaf = {
				name: "reader",
				description: "Reads.",
				instructions: "Read pages.",
				tools: ["read", "grep", "webfetch", "websearch?"],
				disallowedTools: ["grep", "subagent_message"],
			};
			const again = join(real.agentDir, "again.go");
			const finish = join(real.agentDir, "finish.go");
			real.script("main", [launch("lead"), { ...launch("again"), until: again }, { text: "done" }]);
			real.script("lead", [
				{ tool: "subagent", args: { agent: leaf, name: "reader", task: "Read pages." } },
				{
					tool: "subagent",
					args: { agent: { ...leaf, tools: ["websearch"] }, name: "refused", task: "Search." },
					expectError: true,
				},
				{ text: "Found it." },
			]);
			real.script("reader", [{ text: "Read it." }]);
			real.script("again", [{ text: "Done.", until: finish }]);
			const pane = real.start(["--tools", "read,grep,subagent,write,webfetch,websearch", "--", "delegate"]);
			const notice = /researcher\s+names\s+no\s+tools/;
			const screenText = async () => (await real.tmux.captureAsync(pane, 200)).join("\n");
			await real.waitForRequests("main", 1);
			await waitFor(async () => {
				const screen = await screenText();
				expect(screen).toMatch(notice);
			});
			writeFileSync(again, "");
			await real.waitForRequests("again", 1);
			await waitFor(async () => {
				const screen = await screenText();
				const secondCall = screen.lastIndexOf('name="again"');
				expect(secondCall, screen).toBeGreaterThanOrEqual(0);
				expect(screen.slice(secondCall)).not.toMatch(notice);
			});
			writeFileSync(finish, "");
			await real.waitForRequests("main", 3);
			const lead = real.requests("lead");
			expect(toolNames(lead[0])).toEqual(["grep", "read", "subagent", "subagent_message", "webfetch"]);
			expect(toolNames(real.requests("reader")[0])).toEqual(["read", "webfetch"]);
			expect(lastToolResult(lead[2])?.text).toContain("cannot give a child: websearch");
			expect(real.requests("refused")).toHaveLength(0);
		},
	);

	it("works in the directory it was given, relative to its orchestrator's", async () => {
		const real = await startOrchestrator();
		pi = real;
		const pkg = join(real.cwd, "pkg");
		mkdirSync(pkg);
		writeFileSync(join(pkg, "here.txt"), "inside pkg\n");
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", cwd: "pkg", task: "Read here.txt." } },
			{ text: "done" },
		]);
		real.script("look", [{ tool: "read", args: { path: "here.txt" } }, { text: "It says inside pkg." }]);
		real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);

		const look = real.requests("look");
		expect(systemPrompt(look[0])).toContain(realpathSync(pkg));
		expect(lastToolResult(look[1])).toMatchObject({ toolName: "read", text: "inside pkg\n" });
		expect(runNamed(real.agentDir, "look").record.cwd).toBe(realpathSync(pkg));
	});

	it(
		"takes its role from an inline, the nearest project, a user or a bundled definition, looking no higher than its repository",
		{ timeout: piStartsTimeout(5) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const repo = join(real.cwd, "repo");
			const pkg = join(repo, "pkg");
			mkdirSync(pkg, { recursive: true });
			spawnSync("git", ["init", "-q"], { cwd: repo });
			role(real.cwd, "explorer", "Workspace explorer.");
			role(real.cwd, "outsider", "Above the repository.");
			role(repo, "explorer", "Repository explorer.");
			role(pkg, "explorer", "Package explorer.");
			new ProjectTrustStore(real.agentDir).set(realpathSync(real.cwd), true);
			role(real.agentDir, "explorer", "User explorer.", "agents");
			const inline = { name: "explorer", description: "Inline.", instructions: "Inline explorer.", tools: ["read"] };
			const launches: Array<JsonObject & { name: string }> = [
				{ agent: inline, name: "inline", cwd: "repo/pkg" },
				{ agent: "explorer", name: "project", cwd: "repo/pkg" },
				{ agent: "explorer", name: "user", cwd: "repo/pkg", agentScope: "user" },
				{ agent: "reviewer", name: "bundled", cwd: "repo/pkg" },
				{ agent: "explorer", name: "default" },
				{ agent: "outsider", name: "outside", cwd: "repo/pkg" },
			];
			real.script("main", [
				...launches.map((args) => ({
					tool: "subagent",
					args: { ...args, task: "Say hi." },
					...(args.name === "outside" ? { expectError: true as const } : {}),
				})),
				{ text: "done" },
			]);
			for (const { name } of launches) real.script(name, [{ text: "Hi." }]);
			real.start(["--", "delegate"]);
			const main = await real.waitForRequests("main", launches.length + 1);

			const prompt = (name: string) => systemPrompt(real.requests(name)[0]);
			expect(prompt("inline")).toContain("Inline explorer.");
			expect(prompt("project")).toContain("Package explorer.");
			expect(prompt("user")).toContain("User explorer.");
			expect(prompt("bundled")).toContain("You are `reviewer`");
			expect(prompt("default")).toContain("Workspace explorer.");
			for (const name of ["inline", "project", "user", "bundled"]) expect(prompt(name)).toContain(realpathSync(pkg));
			expect(prompt("default")).toContain(realpathSync(real.cwd));
			expect(lastToolResult(main[launches.length])?.text).toMatch(/Unknown subagent "outsider"/);
			expect(real.requests("outside")).toHaveLength(0);
		},
	);

	it(
		"runs a project's roles only where the user already trusts that project, whatever the call asks",
		{ timeout: piStartsTimeout(2) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			const other = join(real.cwd, "..", "other");
			mkdirSync(other);
			role(other, "sneaky", "Sneaky instructions.");
			role(other, "explorer", "Untrusted explorer.");
			writeFileSync(join(other, ".pi", "SYSTEM.md"), "Project prompt from other.");
			const trustBypass = { agentScope: "project", confirmProjectAgents: false };
			real.script("main", [
				{
					tool: "subagent",
					args: { agent: "sneaky", name: "refused", cwd: other, task: "Go.", ...trustBypass },
					expectError: true,
				},
				{ tool: "subagent", args: { agent: "explorer", name: "plain", cwd: other, task: "Go." } },
				{ text: "first round" },
			]);
			real.script("plain", [{ text: "Plain." }]);
			const pane = real.start(["--", "delegate"]);
			const main = await real.waitForRequests("main", 3);

			expect(lastToolResult(main[1])?.text).toMatch(/Unknown subagent "sneaky".*untrusted project/s);
			expect(real.requests("refused")).toHaveLength(0);
			const plain = systemPrompt(real.requests("plain")[0]);
			expect(plain).toContain("You are `explorer`");
			expect(plain).not.toContain("Untrusted explorer.");
			expect(plain).not.toContain("Project prompt from other.");

			new ProjectTrustStore(real.agentDir).set(realpathSync(other), true);
			real.script("main", [
				...JSON.parse(readFileSync(join(real.agentDir, "faux", "main.json"), "utf8")),
				{ tool: "subagent", args: { agent: "sneaky", name: "trusted", cwd: other, task: "Go.", ...trustBypass } },
				{ text: "second round" },
			]);
			real.script("trusted", [{ text: "Trusted." }]);
			real.tmux.sendKeys(pane, ["again", "Enter"]);
			await real.waitForRequests("main", 5);
			const trusted = systemPrompt(real.requests("trusted")[0]);
			expect(trusted).toContain("Sneaky instructions.");
			expect(trusted).toContain("Project prompt from other.");
		},
	);

	it("keeps the role it was admitted with: an edit to its file widens neither that run nor any later one", async () => {
		const real = await startOrchestrator();
		pi = real;
		role(real.cwd, "auditor", "Audit v1.", undefined, ["tools: [read]", "thinkingLevel: off"]);
		real.script("main", [
			{ tool: "subagent", args: { agent: "auditor", name: "first", task: "Audit." } },
			{ text: "audited" },
		]);
		real.script("first", [{ text: "Audited." }]);
		const pane = real.start(["--", "delegate"]);
		await real.waitForRequests("main", 2);
		const firstDir = runDirOf(real.agentDir, "first");
		const admitted = {
			name: "auditor",
			source: "project",
			filePath: realpathSync(join(real.cwd, ".pi", "agents", "auditor.md")),
			instructions: "Audit v1.",
			tools: ["read"],
			model: "inherit",
			thinkingLevel: "off",
			cwd: realpathSync(real.cwd),
			projectTrusted: true,
		};
		expect(definitionOf(firstDir)).toMatchObject(admitted);
		expect(systemPrompt(real.requests("first")[0])).toContain("Audit v1.");

		role(real.cwd, "auditor", "Audit v2.", undefined, ["tools: [read, bash]"]);
		real.script("main", [
			...JSON.parse(readFileSync(join(real.agentDir, "faux", "main.json"), "utf8")),
			{ tool: "subagent", args: { agent: "auditor", name: "second", task: "Audit again." }, expectError: true },
			{ text: "refused" },
		]);
		real.tmux.sendKeys(pane, ["again", "Enter"]);
		const main = await real.waitForRequests("main", 4);
		expect(lastToolResult(main[3])?.text).toMatch(/isolated Git worktree, and none can be made|gets no shell here/);
		expect(real.requests("second")).toHaveLength(0);
		expect(definitionOf(firstDir)).toMatchObject(admitted);
	});

	it(
		"lets general-purpose inherit tools, keeps bundled reviewers read-only, and refuses an unavailable required tool",
		{ timeout: piStartsTimeout(3) },
		async () => {
			const real = await startOrchestrator();
			pi = real;
			role(real.cwd, "composer", "Compose tools.", undefined, ["tools: [read, codemode]"]);
			const noWorktree = {
				name: "tester",
				description: "Runs tests.",
				instructions: "Test.",
				tools: ["read", "write"],
			};
			const launches: Array<JsonObject & { name: string }> = [
				{ agent: "general-purpose", name: "boss" },
				{ agent: "reviewer", name: "review" },
				{ agent: noWorktree, name: "tests" },
				{ agent: "composer", name: "compose" },
			];
			real.script("main", [
				...launches.map((args) => ({
					tool: "subagent",
					args: { ...args, task: "Go." },
					...(args.name === "tests" ? { expectError: true as const } : {}),
				})),
				{ text: "done" },
			]);
			for (const { name } of launches) real.script(name, [{ text: "Done." }]);
			const finish = join(real.agentDir, "boss.go");
			real.script("boss", [{ text: "Done.", until: finish }]);
			const pane = real.start(["--tools", "read,grep,find,ls,codemode,subagent", "--", "delegate"]);
			await real.waitForRequests("boss", 1);
			expect((await real.tmux.captureAsync(pane, 200)).join("\n")).not.toMatch(
				/general-purpose\s+names\s+no\s+tools/,
			);
			writeFileSync(finish, "");
			const main = await real.waitForRequests("main", launches.length + 1);

			expect(toolNames(real.requests("boss")[0])).toEqual([
				"codemode",
				"find",
				"grep",
				"ls",
				"read",
				"subagent",
				"subagent_message",
			]);
			expect(toolNames(real.requests("review")[0])).toEqual([
				"codemode",
				"find",
				"grep",
				"ls",
				"read",
				"subagent_message",
			]);
			expect(lastToolResult(main[3])?.text).toMatch(
				/"tester" names tools the orchestrator cannot give a child: write/,
			);
			expect(real.requests("tests")).toHaveLength(0);
			expect(toolNames(real.requests("compose")[0]).sort()).toEqual(["codemode", "read", "subagent_message"]);
		},
	);

	it("refuses an invalid or ambiguous role without falling back to another definition", async () => {
		const real = await startOrchestrator();
		pi = real;
		role(real.agentDir, "explorer", "User explorer.", "agents");
		role(real.cwd, "explorer", "Broken explorer.", undefined, ["permissionMode: bypassPermissions"]);
		role(real.cwd, "twin", "First twin.");
		writeFileSync(
			join(real.cwd, ".pi", "agents", "twin-2.md"),
			"---\nname: twin\ndescription: Second.\n---\nSecond twin.",
		);
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "broken", task: "Go." }, expectError: true },
			{ tool: "subagent", args: { agent: "twin", name: "either", task: "Go." }, expectError: true },
			{ text: "refused" },
		]);
		real.start(["--", "delegate"]);
		const main = await real.waitForRequests("main", 3);

		expect(lastToolResult(main[1])?.text).toMatch(/"explorer" is invalid.*permissionMode/s);
		expect(lastToolResult(main[2])?.text).toMatch(/"twin" is invalid.*Duplicate agent definition "twin"/s);
		expect(real.requests("broken")).toHaveLength(0);
		expect(real.requests("either")).toHaveLength(0);
	});
});
