import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	discoverAgentDefinitions,
	formatAgentRoutingDescriptions,
	resolveAgentDefinition,
} from "../ext/subagents/definitions.ts";
import { rpcRunTools } from "../ext/subagents/rpc-runs.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `bluclawd-defs-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("Task 1 (M1) — Agent definitions and bundled roles", () => {
	it("loads bundled general-purpose, explorer and reviewer roles with explicit tools for the readers", () => {
		const cwd = makeTempDir("cwd");
		const agentDir = makeTempDir("agent");

		const catalog = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		expect(catalog.diagnostics).toEqual([]);
		expect(catalog.definitions.map((d) => d.name)).toEqual(["explorer", "general-purpose", "reviewer"]);
		expect(catalog.definitions.map((d) => d.tools)).toEqual([
			["read", "grep", "find", "ls", "codemode?", "websearch?", "webfetch?"],
			undefined,
			["read", "grep", "find", "ls", "codemode?", "websearch?", "webfetch?"],
		]);

		const generalPurpose = resolveAgentDefinition(catalog, "general-purpose");
		expect(generalPurpose.ok).toBe(true);
		if (generalPurpose.ok) {
			expect(generalPurpose.definition.source).toBe("bundled");
			expect(generalPurpose.definition.instructions).toContain("subagent_message");
			expect(generalPurpose.definition.instructions).toMatch(/never revert, stash, or reset/i);
			expect(generalPurpose.definition.instructions).toContain("Blockers");
		}

		const explorer = resolveAgentDefinition(catalog, "explorer");
		expect(explorer.ok).toBe(true);
		if (explorer.ok) {
			expect(explorer.definition.source).toBe("bundled");
			expect(explorer.definition.model).toBe("inherit");
			expect(explorer.definition.instructions).toContain("path:line");
			expect(explorer.definition.instructions).toContain("Scope");
			expect(explorer.definition.instructions).toContain("Blockers");
			expect(explorer.definition.instructions).toMatch(/assumption/i);
		}

		const reviewer = resolveAgentDefinition(catalog, "reviewer");
		expect(reviewer.ok).toBe(true);
		if (reviewer.ok) {
			expect(reviewer.definition.source).toBe("bundled");
			expect(reviewer.definition.instructions).toContain("path:line");
			expect(reviewer.definition.instructions).toContain("Scope");
			expect(reviewer.definition.instructions).toContain("Blockers");
			expect(reviewer.definition.instructions).toContain("Do not modify files");
		}
	});

	it("enforces scope precedence (trusted project > user > bundled) and ignores untrusted project definitions", () => {
		const cwd = makeTempDir("prec-cwd");
		const agentDir = makeTempDir("prec-agent");
		const projectAgentsDir = join(cwd, ".pi", "agents");
		const userAgentsDir = join(agentDir, "agents");
		mkdirSync(projectAgentsDir, { recursive: true });
		mkdirSync(userAgentsDir, { recursive: true });

		writeFileSync(
			join(userAgentsDir, "explorer.md"),
			[
				"---",
				"name: explorer",
				"description: User customized explorer.",
				"tools: [read, grep]",
				"model: openai/gpt-5",
				"---",
				"User explorer body.",
			].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(projectAgentsDir, "explorer.md"),
			[
				"---",
				"name: explorer",
				"description: Project customized explorer.",
				"tools: [read]",
				"---",
				"Project explorer body.",
			].join("\n"),
			"utf8",
		);

		const trustedCatalog = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		const trustedExplorer = resolveAgentDefinition(trustedCatalog, "explorer");
		expect(trustedExplorer.ok).toBe(true);
		if (trustedExplorer.ok) {
			expect(trustedExplorer.definition.source).toBe("project");
			expect(trustedExplorer.definition.description).toBe("Project customized explorer.");
			expect(trustedExplorer.definition.tools).toEqual(["read"]);
		}

		const untrustedCatalog = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: false });
		const untrustedExplorer = resolveAgentDefinition(untrustedCatalog, "explorer");
		expect(untrustedExplorer.ok).toBe(true);
		if (untrustedExplorer.ok) {
			expect(untrustedExplorer.definition.source).toBe("user");
			expect(untrustedExplorer.definition.description).toBe("User customized explorer.");
			expect(untrustedExplorer.definition.tools).toEqual(["read", "grep"]);
			expect(untrustedExplorer.definition.model).toBe("openai/gpt-5");
		}
		expect(untrustedCatalog.diagnostics.some((d) => d.includes("untrusted project"))).toBe(true);
	});

	it("rejects invalid YAML, unknown capability fields, invalid tool names, unverified model aliases, obsolete maxTurns, and duplicate names without silent fallback", () => {
		const cwd = makeTempDir("invalid-cwd");
		const agentDir = makeTempDir("invalid-agent");
		const userAgentsDir = join(agentDir, "agents");
		mkdirSync(userAgentsDir, { recursive: true });

		writeFileSync(
			join(userAgentsDir, "explorer.md"),
			[
				"---",
				"name: explorer",
				"description: Broken override with unsupported capability field.",
				"permissionMode: bypassPermissions",
				"---",
				"Body",
			].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(userAgentsDir, "shell-worker.md"),
			[
				"---",
				"name: shell-worker",
				"description: Names a tool that cannot exist.",
				'tools: [read, "rm -rf"]',
				"---",
				"Body",
			].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(userAgentsDir, "bad-model.md"),
			[
				"---",
				"name: bad-model",
				"description: Uses alias instead of provider/model.",
				"model: sonnet",
				"---",
				"Body",
			].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(userAgentsDir, "legacy-turns.md"),
			["---", "name: legacy-turns", "description: Declares a turn limit.", "maxTurns: 50", "---", "Body"].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(userAgentsDir, "dup-a.md"),
			["---", "name: duplicate-role", "description: First dup.", "---", "Body A"].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(userAgentsDir, "dup-b.md"),
			["---", "name: duplicate-role", "description: Second dup.", "---", "Body B"].join("\n"),
			"utf8",
		);

		writeFileSync(
			join(userAgentsDir, "sub_reserved.md"),
			["---", "name: sub_reserved", "description: Reserved prefix.", "---", "Body"].join("\n"),
			"utf8",
		);

		writeFileSync(join(userAgentsDir, "malformed.md"), ["---", "name: [unclosed", "---", "Body"].join("\n"), "utf8");

		const catalog = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });

		const reviewer = resolveAgentDefinition(catalog, "reviewer");
		expect(reviewer.ok).toBe(true);

		const explorer = resolveAgentDefinition(catalog, "explorer");
		expect(explorer.ok).toBe(false);
		if (!explorer.ok) {
			expect(explorer.error).toContain("permissionMode");
		}

		const shellWorker = resolveAgentDefinition(catalog, "shell-worker");
		expect(shellWorker.ok).toBe(false);
		if (!shellWorker.ok) {
			expect(shellWorker.error).toContain('invalid tool name "rm -rf"');
		}

		const dup = resolveAgentDefinition(catalog, "duplicate-role");
		expect(dup.ok).toBe(false);
		if (!dup.ok) {
			expect(dup.error).toMatch(/duplicate/i);
		}

		const badModel = resolveAgentDefinition(catalog, "bad-model");
		expect(badModel.ok).toBe(false);
		if (!badModel.ok) {
			expect(badModel.error).toContain("sonnet");
		}

		const legacyTurns = resolveAgentDefinition(catalog, "legacy-turns");
		expect(legacyTurns.ok).toBe(false);
		if (!legacyTurns.ok) {
			expect(legacyTurns.error).toMatch(/maxTurns.*remove this field/);
		}

		const routing = formatAgentRoutingDescriptions(catalog);
		expect(routing).toContain("reviewer");
		expect(routing).not.toContain("shell-worker");
		expect(routing).not.toContain("duplicate-role");
	});

	it("rejects agent definition symlinks that escape the scope directory", () => {
		const cwd = makeTempDir("symlink-cwd");
		const agentDir = makeTempDir("symlink-agent");
		const outsideDir = makeTempDir("outside");
		const userAgentsDir = join(agentDir, "agents");
		mkdirSync(userAgentsDir, { recursive: true });

		const outsideFile = join(outsideDir, "escaped.md");
		writeFileSync(
			outsideFile,
			["---", "name: escaped", "description: Outside symlink.", "---", "Body"].join("\n"),
			"utf8",
		);
		symlinkSync(outsideFile, join(userAgentsDir, "escaped.md"));

		const symlinkCatalog = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		expect(resolveAgentDefinition(symlinkCatalog, "escaped").ok).toBe(false);
	});

	it.each([
		["api-auditor", ["read", "bash"]],
		["explorer", ["write"]],
		["reviewer", ["edit", "grep"]],
		["builder", ["read", "grep", "find", "ls", "edit", "write", "bash"]],
	])("keeps an explicit %s tools list as an opt-in restriction", (name, tools) => {
		const cwd = makeTempDir("capabilities");
		const agentDir = makeTempDir("capabilities-agent");
		const agents = join(agentDir, "agents");
		mkdirSync(agents);
		writeFileSync(
			join(agents, `${name}.md`),
			[
				"---",
				`name: ${name}`,
				"description: Explicit capabilities.",
				`tools: [${tools.join(", ")}]`,
				"---",
				"Stay within the supplied task.",
			].join("\n"),
		);
		const result = resolveAgentDefinition(discoverAgentDefinitions({ cwd, agentDir }), name);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.definition.tools).toEqual(tools);
	});

	it("treats a saved role without tools as inheriting the parent's capabilities", () => {
		const cwd = makeTempDir("inherit");
		const agentDir = makeTempDir("inherit-agent");
		mkdirSync(join(agentDir, "agents"));
		writeFileSync(
			join(agentDir, "agents", "general-purpose.md"),
			"---\nname: general-purpose\ndescription: Any task.\n---\nDo the assigned work.",
		);
		const role = resolveAgentDefinition(discoverAgentDefinitions({ cwd, agentDir }), "general-purpose");
		expect(role.ok).toBe(true);
		if (role.ok) expect(role.definition.tools).toBeUndefined();
	});

	it("parses a role thinkingLevel and rejects one outside the thinking vocabulary", () => {
		const cwd = makeTempDir("thinking");
		const agentDir = makeTempDir("thinking-agent");
		mkdirSync(join(agentDir, "agents"));
		writeFileSync(
			join(agentDir, "agents", "deep.md"),
			"---\nname: deep\ndescription: Deep.\nthinkingLevel: max\n---\nThink hard.",
		);
		writeFileSync(
			join(agentDir, "agents", "odd.md"),
			"---\nname: odd\ndescription: Odd.\nthinkingLevel: ultra\n---\nThink.",
		);
		const catalog = discoverAgentDefinitions({ cwd, agentDir });
		expect(resolveAgentDefinition(catalog, "deep")).toMatchObject({ ok: true, definition: { thinkingLevel: "max" } });
		expect(resolveAgentDefinition(catalog, "odd")).toMatchObject({
			ok: false,
			error: expect.stringMatching(/Invalid "thinkingLevel" value "ultra".*must be one of off, minimal/),
		});
	});

	it.each([
		["12", { ok: true, definition: { tokenBudget: 12 } }],
		...["0", "-2", "1.5", '"12"', "true", "null"].map(
			(value) =>
				[
					value,
					{ ok: false, error: expect.stringMatching(/Invalid "tokenBudget".*must be a positive integer/) },
				] as const,
		),
	] as const)("validates a role with tokenBudget: %s", (value, expected) => {
		const cwd = makeTempDir("budget-cwd");
		const agentDir = makeTempDir("budget-agent");
		const agents = join(agentDir, "agents");
		mkdirSync(agents);
		writeFileSync(
			join(agents, "scout.md"),
			`---\nname: scout\ndescription: Scout.\ntokenBudget: ${value}\n---\nLook around.`,
		);
		expect(resolveAgentDefinition(discoverAgentDefinitions({ cwd, agentDir }), "scout")).toMatchObject(expected);
	});

	it("freezes discovered definitions so mid-run file edits do not mutate active definitions until reload", () => {
		const cwd = makeTempDir("freeze-cwd");
		const agentDir = makeTempDir("freeze-agent");
		const userAgentsDir = join(agentDir, "agents");
		mkdirSync(userAgentsDir, { recursive: true });

		const filePath = join(userAgentsDir, "auditor.md");
		writeFileSync(
			filePath,
			["---", "name: auditor", "description: Version 1.", "---", "Instructions v1."].join("\n"),
			"utf8",
		);

		const catalogV1 = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		expect(Object.isFrozen(catalogV1)).toBe(true);
		expect(Object.isFrozen(catalogV1.definitions)).toBe(true);

		writeFileSync(
			filePath,
			["---", "name: auditor", "description: Version 2.", "---", "Instructions v2."].join("\n"),
			"utf8",
		);

		const resolvedBeforeReload = resolveAgentDefinition(catalogV1, "auditor");
		expect(resolvedBeforeReload.ok).toBe(true);
		if (resolvedBeforeReload.ok) {
			expect(resolvedBeforeReload.definition.description).toBe("Version 1.");
			expect(resolvedBeforeReload.definition.instructions).toBe("Instructions v1.");
		}

		const catalogV2 = discoverAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		const resolvedAfterReload = resolveAgentDefinition(catalogV2, "auditor");
		expect(resolvedAfterReload.ok).toBe(true);
		if (resolvedAfterReload.ok) {
			expect(resolvedAfterReload.definition.description).toBe("Version 2.");
			expect(resolvedAfterReload.definition.instructions).toBe("Instructions v2.");
		}
	});
});

describe("Project roles for a run's directory", () => {
	const role = (dir: string, name: string, body: string, extra: string[] = []) => {
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", `${name}.md`),
			["---", `name: ${name}`, `description: ${body}`, ...extra, "---", body].join("\n"),
		);
	};
	const instructionsOf = (result: ReturnType<typeof resolveAgentDefinition>) =>
		result.ok ? result.definition.instructions : result.error;

	function nested() {
		const outer = makeTempDir("outer");
		const agentDir = makeTempDir("nested-agent");
		const repo = join(outer, "repo");
		const cwd = join(repo, "pkg", "sub");
		mkdirSync(cwd, { recursive: true });
		role(outer, "outsider", "Above the root.");
		role(outer, "explorer", "Outer explorer.");
		role(repo, "explorer", "Root explorer.");
		role(repo, "rooted", "Root only.");
		role(join(repo, "pkg"), "explorer", "Package explorer.");
		return { outer, agentDir, repo, cwd };
	}

	it("looks from the run's directory up to its root, the nearest definition of a name winning", () => {
		const { agentDir, repo, cwd } = nested();
		const catalog = discoverAgentDefinitions({ cwd, root: repo, agentDir, projectTrusted: () => true });
		expect(instructionsOf(resolveAgentDefinition(catalog, "explorer"))).toBe("Package explorer.");
		expect(instructionsOf(resolveAgentDefinition(catalog, "rooted"))).toBe("Root only.");
		expect(resolveAgentDefinition(catalog, "outsider").ok).toBe(false);
	});

	it("does not fall back past an invalid nearer definition", () => {
		const { agentDir, repo, cwd } = nested();
		role(join(repo, "pkg"), "explorer", "Broken.", ["tools: 42"]);
		const catalog = discoverAgentDefinitions({ cwd, root: repo, agentDir, projectTrusted: () => true });
		expect(instructionsOf(resolveAgentDefinition(catalog, "explorer"))).toMatch(/invalid and cannot be launched/);
	});

	it("skips the roles of a directory the user does not trust, and says so", () => {
		const { agentDir, repo, cwd } = nested();
		const catalog = discoverAgentDefinitions({ cwd, root: repo, agentDir, projectTrusted: (dir) => dir === repo });
		expect(instructionsOf(resolveAgentDefinition(catalog, "explorer"))).toBe("Root explorer.");
		expect(catalog.diagnostics.join("\n")).toContain(join(repo, "pkg", ".pi", "agents"));
	});

	it("narrows the eligible sources by scope without trusting more", () => {
		const { agentDir, repo, cwd } = nested();
		mkdirSync(join(agentDir, "agents"));
		writeFileSync(
			join(agentDir, "agents", "explorer.md"),
			"---\nname: explorer\ndescription: User explorer.\n---\nUser explorer.",
		);
		const discover = (scope: "user" | "project" | "both", trusted = true) =>
			discoverAgentDefinitions({ cwd, root: repo, agentDir, projectTrusted: () => trusted, scope });
		expect(instructionsOf(resolveAgentDefinition(discover("both"), "explorer"))).toBe("Package explorer.");
		expect(instructionsOf(resolveAgentDefinition(discover("user"), "explorer"))).toBe("User explorer.");
		expect(resolveAgentDefinition(discover("user"), "reviewer")).toMatchObject({
			ok: true,
			definition: { source: "bundled" },
		});
		expect(instructionsOf(resolveAgentDefinition(discover("project"), "explorer"))).toBe("Package explorer.");
		expect(resolveAgentDefinition(discover("project"), "reviewer").ok).toBe(false);
		expect(resolveAgentDefinition(discover("project", false), "explorer").ok).toBe(false);
	});
});

it("grants nested run controls only when the orchestrator and role allow them", () => {
	const role = { name: "relay", tools: ["read", "subagent"], disallowedTools: ["subagent_stop"] };
	const available = ["read", "subagent", "subagent_resume", "subagent_stop"];
	expect(rpcRunTools(role, available, undefined)).toEqual({
		ok: true,
		tools: ["read", "subagent", "subagent_resume"],
	});
	expect(rpcRunTools(role, available, undefined, false)).toEqual({ ok: true, tools: ["read"] });
	const withoutResume = available.filter((tool) => tool !== "subagent_resume");
	expect(rpcRunTools(role, withoutResume, undefined)).toEqual({ ok: true, tools: ["read", "subagent"] });
});

describe("A run's tools where its commands cannot be contained, as on Linux and WSL", () => {
	const noShell = { ok: false as const, reason: "only on macOS and Linux, not on win32" };
	const orchestrators = ["read", "grep", "find", "ls", "edit", "write", "bash"];

	it("gives the bundled general-purpose every tool but the shell, so it still edits", () => {
		const catalog = discoverAgentDefinitions({
			cwd: makeTempDir("cwd"),
			agentDir: makeTempDir("agent"),
			projectTrusted: true,
		});
		const generalPurpose = resolveAgentDefinition(catalog, "general-purpose");
		if (!generalPurpose.ok) throw new Error(generalPurpose.error);
		expect(rpcRunTools(generalPurpose.definition, orchestrators, noShell)).toEqual({
			ok: true,
			tools: ["read", "grep", "find", "ls", "edit", "write"],
		});
	});

	it("refuses a role that names bash, with the reason", () => {
		const tester = { name: "tester", tools: ["read", "bash"] };
		expect(rpcRunTools(tester, orchestrators, noShell)).toEqual({
			ok: false,
			error: 'Subagent role "tester" names bash, and a run gets no shell here: only on macOS and Linux, not on win32. Give it a role that does not run commands.',
		});
	});
});
