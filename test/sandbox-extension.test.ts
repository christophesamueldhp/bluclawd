import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
	createEventBus,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EventBus,
	type ExtensionAPI,
	type ExtensionToolContext,
	getAgentDir,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import permissions from "../ext/permissions/index.ts";
import sandbox, { networkAsker } from "../ext/sandbox/index.ts";
import {
	resetBashWrapOnLoad,
	type SandboxEngine,
	sandboxStatus,
	setSandboxEngine,
	stopSandbox,
	wrapExec,
} from "../ext/sandbox/runtime.ts";

const reaper = vi.hoisted(() => ({ problem: undefined as string | undefined }));
vi.mock("../ext/sandbox/reaper.ts", () => ({
	reapDescendantsOfSimpleCommand: (exec: unknown) => exec,
	prepareReaper: async () => reaper.problem,
}));

describe("networkAsker", () => {
	const ui = (answer: boolean) => ({ hasUI: true, ui: { confirm: vi.fn(async () => answer) } });

	it("asks once per host and port, concurrent asks sharing one dialog", async () => {
		const ctx = ui(true);
		const asker = networkAsker(() => ctx as any);
		const [a, b] = await Promise.all([
			asker.ask({ host: "x.com", port: 443 }),
			asker.ask({ host: "x.com", port: 443 }),
		]);
		expect([a, b, await asker.ask({ host: "x.com", port: 443 })]).toEqual([true, true, true]);
		expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
		expect(ctx.ui.confirm).toHaveBeenCalledWith(
			"Network access",
			"Allow the model's commands to reach x.com:443 for this session?",
		);
		await asker.ask({ host: "x.com", port: 80 });
		expect(ctx.ui.confirm).toHaveBeenCalledTimes(2);
	});

	it("denies without a UI, and asks again after forget", async () => {
		const ctx = { hasUI: false, ui: { confirm: vi.fn(async () => true) } };
		const asker = networkAsker(() => ctx as any);
		expect(await asker.ask({ host: "x.com", port: undefined })).toBe(false);
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		ctx.hasUI = true;
		asker.forget();
		expect(await asker.ask({ host: "x.com", port: undefined })).toBe(true);
	});

	it("opens one dialog at a time", async () => {
		let open = 0;
		let maxOpen = 0;
		const confirm = vi.fn(async () => {
			open++;
			maxOpen = Math.max(maxOpen, open);
			await new Promise((resolve) => setTimeout(resolve, 0));
			open--;
			return true;
		});
		const asker = networkAsker(() => ({ hasUI: true, ui: { confirm } }) as any);
		const answers = await Promise.all([
			asker.ask({ host: "a.com", port: 443 }),
			asker.ask({ host: "b.com", port: 443 }),
		]);
		expect(answers).toEqual([true, true]);
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(maxOpen).toBe(1);
	});

	it("denies when reading the session throws", async () => {
		const asker = networkAsker(() => {
			throw new Error("stale ctx");
		});
		expect(await asker.ask({ host: "x.com", port: 443 })).toBe(false);
	});
});

describe("the extension", () => {
	let home: string;
	let dir: string;
	let engine: SandboxEngine & { configs: SandboxRuntimeConfig[]; resets: number };
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "bluclawd-sandbox-home-"));
		dir = mkdtempSync(join(tmpdir(), "bluclawd-sandbox-cwd-"));
		saved.HOME = process.env.HOME;
		for (const key of Object.keys(process.env)) {
			if (key.endsWith("_CODING_AGENT_DIR")) {
				saved[key] = process.env[key];
				delete process.env[key];
			}
		}
		process.env.HOME = home;
		mkdirSync(getAgentDir(), { recursive: true });
		const configs: SandboxRuntimeConfig[] = [];
		engine = {
			configs,
			resets: 0,
			isSupportedPlatform: () => true,
			checkDependencies: () => ({ errors: [], warnings: [] }),
			canBlockUnixSockets: async () => true,
			initialize: async (config) => {
				configs.push(config);
			},
			updateConfig: (config) => {
				configs.push(config);
			},
			getLinuxGlobPatternWarnings: () => [],
			wrapWithSandbox: async (command) => command,
			annotateStderrWithSandboxFailures: (_id, stderr) => stderr,
			cleanupAfterCommand: () => {},
			reset: async () => {
				engine.resets++;
			},
		};
		setSandboxEngine(engine);
	});
	afterEach(async () => {
		reaper.problem = undefined;
		await stopSandbox();
		setSandboxEngine(undefined);
		resetBashWrapOnLoad();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(home, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	});

	type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

	function load(
		settings: Record<string, unknown>,
		registerTool?: (tool: RegisteredTool) => void,
		mode: ExtensionToolContext["mode"] = "tui",
	) {
		writeFileSync(join(getAgentDir(), "settings.json"), JSON.stringify(settings));
		const handlers: Record<string, (event: any, ctx: any) => Promise<any>> = {};
		const notes: string[] = [];
		const commands: Record<string, any> = {};
		const events = createEventBus();
		sandbox({
			registerTool,
			registerCommand: (name: string, command: any) => {
				commands[name] = command;
			},
			on: (event: string, handler: any) => {
				handlers[event] = handler;
			},
			events,
		} as any);
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "test-session" },
			waitForIdle: vi.fn(async () => {}),
			ui: {
				notify: (text: string) => notes.push(text),
				confirm: async () => false,
				select: vi.fn<(...args: any[]) => Promise<string | undefined>>(async () => undefined),
			},
		};
		const start = (reason: SessionStartEvent["reason"] = "startup") =>
			handlers.session_start({ type: "session_start", reason }, ctx);
		const call = (toolName: string) => handlers.tool_call({ toolName, input: { command: "Get-Content x" } }, ctx);
		const command = (args = "") => commands.sandbox.handler(args, ctx);
		return { handlers, ctx, notes, start, call, command, commands, events };
	}

	function loadPermissions(ctx: ReturnType<typeof load>["ctx"], events: EventBus) {
		const handlers: Record<string, (event: any, ctx: any) => Promise<any>> = {};
		permissions({
			on: (event: string, handler: any) => {
				handlers[event] = handler;
			},
			registerShortcut: () => {},
			events,
		} as any);
		const permissionsCtx = {
			...ctx,
			ui: { ...ctx.ui, setStatus: () => {}, theme: { fg: (_c: string, t: string) => t } },
		};
		return {
			start: (event: SessionStartEvent) => handlers.session_start(event, permissionsCtx),
			call: (toolName: string, path: string) => handlers.tool_call({ toolName, input: { path } }, permissionsCtx),
		};
	}

	function loadFileTools(settings: Record<string, unknown>) {
		const tools = new Map<string, RegisteredTool>();
		const session = load(settings, (tool) => tools.set(tool.name, tool));
		const toolContext = () => ({ cwd: session.ctx.cwd }) as ExtensionToolContext;
		return {
			...session,
			toolContext,
			async execute(name: string, input: Parameters<RegisteredTool["execute"]>[1]) {
				const tool = tools.get(name);
				if (!tool) throw new Error(`Expected a registered ${name} tool`);
				return tool.execute(name, input, undefined, undefined, toolContext());
			},
		};
	}

	it.each([
		{ enabled: false, respectGitignore: undefined },
		{ enabled: true, respectGitignore: undefined },
		{ enabled: false, respectGitignore: false },
		{ enabled: true, respectGitignore: false },
	])(
		"applies the global .gitignore search setting with sandbox settings %j",
		async ({ enabled, respectGitignore }) => {
			mkdirSync(join(dir, "dist"));
			mkdirSync(join(dir, ".pi"));
			writeFileSync(
				join(dir, ".pi", "settings.json"),
				JSON.stringify({ search: { respectGitignore: respectGitignore === false } }),
			);
			writeFileSync(join(dir, ".gitignore"), "dist/\n");
			writeFileSync(join(dir, "dist", "bundle.js"), "searchable fixture\n");
			writeFileSync(join(dir, "source.js"), "searchable fixture\n");
			const { start, execute, toolContext } = loadFileTools({ sandbox: { enabled }, search: { respectGitignore } });
			await start();

			const grep = (await execute("grep", { pattern: "searchable fixture" })).content[0];
			const find = (await execute("find", { pattern: "*.js" })).content[0];
			const paths = respectGitignore === false ? ["dist/bundle.js", "source.js"] : ["source.js"];
			if (grep?.type !== "text" || find?.type !== "text") throw new Error("Expected text search results");
			expect(grep.text.split("\n").sort()).toEqual(paths.map((path) => `${path}:1: searchable fixture`));
			expect(find.text.split("\n").sort()).toEqual(paths);
			const target = { path: "dist/bundle.js" };
			const read = enabled
				? await execute("read", target)
				: await createReadToolDefinition(dir).execute("read", target, undefined, undefined, toolContext());
			expect(read.content).toEqual([{ type: "text", text: "searchable fixture\n" }]);
			const write = { ...target, content: "updated fixture\n" };
			if (enabled) await execute("write", write);
			else await createWriteToolDefinition(dir).execute("write", write, undefined, undefined, toolContext());
			expect(readFileSync(join(dir, "dist", "bundle.js"), "utf8")).toBe("updated fixture\n");
		},
	);

	it("keeps nested .gitignore exceptions and skips ignored paths in targeted searches", async () => {
		mkdirSync(join(dir, "pkg", "dist"), { recursive: true });
		writeFileSync(join(dir, ".gitignore"), "*.js\n");
		writeFileSync(join(dir, "pkg", ".gitignore"), "!keep.js\ndist/\n");
		for (const path of ["pkg/keep.js", "pkg/hide.js", "pkg/dist/keep.js"]) {
			writeFileSync(join(dir, path), "searchable fixture\n");
		}
		const { start, execute } = loadFileTools({});
		await start();

		expect((await execute("find", { path: "pkg", pattern: "*.js" })).content).toEqual([
			{ type: "text", text: "keep.js" },
		]);
		expect((await execute("find", { path: "pkg/dist", pattern: "*.js" })).content).toEqual([
			{ type: "text", text: "No files found matching pattern" },
		]);
		expect((await execute("grep", { path: "pkg", pattern: "searchable fixture", glob: "*.js" })).content).toEqual([
			{ type: "text", text: "keep.js:1: searchable fixture" },
		]);
		expect((await execute("grep", { path: "pkg/hide.js", pattern: "searchable fixture" })).content).toEqual([
			{ type: "text", text: "No matches found" },
		]);
	});

	it.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch))(
		"greps on a fresh Pi install without rg on PATH",
		() => {
			const fixture = join(dir, "fixture");
			mkdirSync(fixture);
			writeFileSync(join(fixture, "source.txt"), "searchable fixture\n");
			const bin = join(dir, "bin");
			mkdirSync(bin);
			const tar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
			symlinkSync(tar, join(bin, "tar"));
			symlinkSync(execFileSync("which", ["gzip"], { encoding: "utf8" }).trim(), join(bin, "gzip"));
			copyFileSync(execFileSync("which", ["rg"], { encoding: "utf8" }).trim(), join(dir, "rg"));
			const archive = join(dir, "ripgrep.tar.gz");
			execFileSync(tar, ["czf", archive, "-C", dir, "rg"]);
			const script = `
				import { readFileSync } from "node:fs";
				import { createSearchGrep } from "./ext/sandbox/confined-grep.ts";
				import { runLocalCommand } from "./ext/sandbox/runtime.ts";
				const [cwd, archive] = process.argv.slice(1);
				globalThis.fetch = async (url) => {
					if (url.endsWith("/releases/latest")) {
						return new Response(null, { status: 302, headers: { location: "/BurntSushi/ripgrep/releases/tag/15.0.0" } });
					}
					if (url.includes("/releases/download/15.0.0/")) return new Response(readFileSync(archive));
					throw new Error("Unexpected download URL: " + url);
				};
				const grep = createSearchGrep({ cwd, respectGitignore: true, runCommand: runLocalCommand });
				const result = await grep.execute("grep", { pattern: "searchable fixture" });
				process.stdout.write(JSON.stringify(result.content));
			`;
			const output = execFileSync(process.execPath, ["--input-type=module", "-e", script, fixture, archive], {
				encoding: "utf8",
				env: { HOME: home, PATH: bin },
			});
			expect(JSON.parse(output)).toEqual([{ type: "text", text: "source.txt:1: searchable fixture" }]);
		},
	);

	it.each([true, false])("find includes dotfiles in wildcard searches (sandbox enabled: %s)", async (enabled) => {
		writeFileSync(join(dir, ".gitignore"), "");
		writeFileSync(join(dir, ".env"), "secret fixture");
		mkdirSync(join(dir, ".config"));
		writeFileSync(join(dir, ".config", "settings.json"), "{}");
		const { start, execute } = loadFileTools({ sandbox: { enabled } });
		await start();

		expect((await execute("find", { pattern: "*gitignore" })).content).toEqual([
			{ type: "text", text: ".gitignore" },
		]);
		const wildcard = (await execute("find", { pattern: "*" })).content[0];
		expect(wildcard?.type === "text" && wildcard.text.split("\n").sort()).toEqual([
			".config",
			".config/settings.json",
			".env",
			".gitignore",
		]);
		expect((await execute("find", { pattern: "**/*.json" })).content).toEqual([
			{ type: "text", text: ".config/settings.json" },
		]);
	});

	it.skipIf(process.platform === "win32")("does not launch the discovered rg outside the sandbox runner", async () => {
		const bin = join(home, "search-bin");
		mkdirSync(bin);
		symlinkSync(execFileSync("which", ["rg"], { encoding: "utf8" }).trim(), join(bin, "system-rg"));
		writeFileSync(
			join(bin, "rg"),
			'#!/bin/sh\nbin=$(/usr/bin/dirname "$0")\nif [ "$1" = "--version" ]; then touch "$bin/probed"; fi\nexec "$bin/system-rg" "$@"\n',
			{ mode: 0o700 },
		);
		vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));
		writeFileSync(join(dir, "source.txt"), "searchable fixture\n");
		const { start, execute } = loadFileTools({ sandbox: { enabled: true } });
		await start();
		expect((await execute("grep", { pattern: "searchable fixture" })).content).toEqual([
			{ type: "text", text: "source.txt:1: searchable fixture" },
		]);
		expect(existsSync(join(bin, "probed"))).toBe(false);
	});

	it.each([true, false])("find honors .ignore and .fdignore (respectGitignore: %s)", async (respectGitignore) => {
		mkdirSync(join(dir, "pkg"));
		writeFileSync(join(dir, ".gitignore"), "git-only.js\n");
		writeFileSync(join(dir, ".ignore"), "ignore-only.js\nrevealed.js\n");
		writeFileSync(join(dir, ".fdignore"), "fd-only.js\n!revealed.js\n");
		writeFileSync(join(dir, "pkg", ".gitignore"), "!ignore-only.js\n");
		for (const name of ["git-only.js", "ignore-only.js", "fd-only.js", "revealed.js", "source.js"]) {
			writeFileSync(join(dir, "pkg", name), "");
		}
		const { start, execute } = loadFileTools({ search: { respectGitignore } });
		await start();

		const result = (await execute("find", { path: "pkg", pattern: "*.js" })).content[0];
		expect(result?.type === "text" && result.text.split("\n").sort()).toEqual(
			respectGitignore ? ["revealed.js", "source.js"] : ["git-only.js", "revealed.js", "source.js"],
		);
	});

	it("releases a default secret for the session and protects it again in a new session", async () => {
		const path = join(home, ".config", "gh", "hosts.yml");
		mkdirSync(join(home, ".config", "gh"), { recursive: true });
		writeFileSync(path, "github fixture");
		const { start, command, execute } = loadFileTools({ sandbox: { enabled: true } });
		await start();
		const read = () => execute("read", { path });
		await expect(read()).rejects.toThrow("default secret");
		await command("allow ~/.config/gh");
		await expect(read()).resolves.toMatchObject({ content: [{ type: "text", text: "github fixture" }] });
		await start("new");
		await expect(read()).rejects.toThrow("/sandbox allow ~/.config/gh");
	});

	it.each(["", " --folder"])("refuses to release a project secret directory%s", async (scope) => {
		mkdirSync(join(dir, ".env.local"));
		writeFileSync(join(dir, ".env.local", "settings"), "secret fixture");
		const { start, command, execute, notes } = loadFileTools({ sandbox: { enabled: true } });
		await start();
		await command(`allow .env.local${scope}`);
		expect(notes.at(-1)).toContain("Project secret releases apply to files only");
		writeFileSync(join(dir, ".env.local", "private.pem"), "secret fixture");
		await command(`allow .env.local/private.pem${scope}`);
		expect(notes.at(-1)).toContain("and its contents cannot be released");
		await command("status");
		expect(notes.at(-1)).not.toContain(".env.local");
		await expect(execute("read", { path: ".env.local/settings" })).rejects.toThrow("default secret");
	});

	it("omits a saved project secret directory from status and keeps it revocable", async () => {
		mkdirSync(join(dir, ".env.local"));
		const { start, command, notes } = loadFileTools({
			sandbox: {
				enabled: true,
				releases: { [realpathSync(dir)]: [{ kind: "project-secret", path: ".env.local" }] },
			},
		});
		await start();
		await command("status");
		expect(notes.at(-1)).not.toContain(".env.local");
		await command("revoke .env.local --folder");
		expect(notes.at(-1)).toBe("Revoked .env.local for the folder.");
	});

	it("inherits a folder release through the real project path and revokes either scope", async () => {
		const settings = { sandbox: { enabled: true } };
		const ssh = join(home, ".ssh");
		const secret = join(ssh, "id_ed25519");
		const subfolder = join(dir, "subfolder");
		const alias = join(home, "project link");
		mkdirSync(ssh);
		mkdirSync(subfolder);
		symlinkSync(dir, alias);
		writeFileSync(secret, "ssh fixture");
		writeFileSync(join(subfolder, ".env"), "project fixture");
		const first = loadFileTools(settings);
		first.ctx.cwd = alias;
		await first.start();
		await first.command("allow ~/.ssh");
		await first.command("allow ~/.ssh --folder");
		await first.command("allow subfolder/.env --folder");
		await first.command("status");
		expect(first.notes.at(-1)).toContain("~/.ssh (session)");
		expect(first.notes.at(-1)).toContain(`~/.ssh (folder: ${realpathSync(dir)})`);
		await first.command("revoke ~/.ssh");
		await first.command("status");
		expect(first.notes.at(-1)).not.toContain("~/.ssh (session)");

		const saved = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
		expect(saved.sandbox.releases).toEqual({
			[realpathSync(dir)]: [
				{ kind: "home-secret", name: ".ssh" },
				{ kind: "project-secret", path: "subfolder/.env" },
			],
		});
		const nested = loadFileTools(saved);
		nested.ctx.cwd = subfolder;
		await nested.start();
		await expect(nested.execute("read", { path: secret })).resolves.toMatchObject({
			content: [{ type: "text", text: "ssh fixture" }],
		});
		await expect(nested.execute("read", { path: ".env" })).resolves.toMatchObject({
			content: [{ type: "text", text: "project fixture" }],
		});
		await nested.command("revoke ~/.ssh --folder");
		await expect(nested.execute("read", { path: secret })).rejects.toThrow("/sandbox allow ~/.ssh");
		await nested.command("status");
		expect(nested.notes.at(-1)).not.toContain("~/.ssh");

		const other = loadFileTools(saved);
		other.ctx.cwd = home;
		await other.start();
		await expect(other.execute("read", { path: secret })).rejects.toThrow("/sandbox allow ~/.ssh");
	});

	it("ignores project releases and refuses invalid paths and commands without a terminal UI", async () => {
		const settingsPath = join(dir, ".pi", "settings.json");
		mkdirSync(join(dir, ".pi"));
		writeFileSync(
			settingsPath,
			JSON.stringify({
				sandbox: { releases: { [realpathSync(dir)]: [{ kind: "project-secret", path: ".env" }] } },
			}),
		);
		writeFileSync(join(dir, ".env"), "project fixture");
		const { start, command, ctx, execute, notes } = loadFileTools({ sandbox: { enabled: true } });
		await start();
		await command("allow /etc");
		expect(notes.at(-1)).toContain("sandbox.filesystem.allowWrite or sandbox.filesystem.denyRead");
		for (const path of [".claude/commands", ".claude/agents"]) {
			await command(`allow ${path}`);
			expect(notes.at(-1)).toContain(".claude is released as one unit");
		}
		await command("allow env EXA_API_KEY");
		expect(notes.at(-1)).toContain("EXA_API_KEY is always withheld");
		ctx.mode = "rpc";
		await command("allow .env");
		expect(notes.at(-1)).toContain("only be changed in the terminal");
		await expect(execute("read", { path: ".env" })).rejects.toThrow("/sandbox allow .env");
	});

	it("fails closed when a global release cannot be parsed", async () => {
		const { start, call, execute } = loadFileTools({
			sandbox: { enabled: true, releases: { [realpathSync(dir)]: ["/etc"] } },
		});
		await start();
		await expect(execute("ls", {})).rejects.toThrow(
			"sandbox.releases must map real folder paths to lists of valid releases",
		);
		expect(await call("bash")).toMatchObject({ block: true });
	});

	it("keeps shell and file tools available when releases are malformed and the sandbox is off", async () => {
		writeFileSync(join(dir, ".env"), "fixture");
		const { start, call, command, execute, notes } = loadFileTools({
			sandbox: { enabled: false, releases: { [realpathSync(dir)]: ["/etc"] } },
		});
		await start();
		expect(notes).toEqual([expect.stringContaining("sandbox.releases")]);
		await command("status");
		expect(notes.at(-1)).toBe("Sandbox: off.");
		expect(await call("bash")).toBeUndefined();
		await expect(execute("find", { pattern: ".env" })).resolves.toMatchObject({
			content: [{ type: "text", text: ".env" }],
		});
	});

	it("saves a profile at idle and uses it after restart when the sandbox is turned on", async () => {
		const settingsPath = join(getAgentDir(), "settings.json");
		const first = load({ sandbox: { enabled: false } });
		await first.start();
		first.ctx.waitForIdle.mockImplementationOnce(async () => {
			expect(JSON.parse(readFileSync(settingsPath, "utf8")).sandbox).toEqual({ enabled: false });
		});
		await first.command("profile read-only");
		expect(first.ctx.waitForIdle).toHaveBeenCalledOnce();
		const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
		expect(saved.sandbox).toEqual({ enabled: false, profile: "read-only" });
		expect(sandboxStatus()).toEqual({ kind: "off" });

		const restarted = load(saved);
		await restarted.start();
		await restarted.command("on");
		await restarted.command("status");
		expect(restarted.notes.at(-1)).toContain("read-only");
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		await restarted.handlers.session_shutdown({ reason: "quit" }, restarted.ctx);
	});

	it("ignores a trusted project's custom lists", async () => {
		const projectSettings = join(dir, ".pi");
		mkdirSync(projectSettings);
		writeFileSync(
			join(projectSettings, "settings.json"),
			JSON.stringify({ sandbox: { profile: "workspace", custom: { read: [home], write: [dir] } } }),
		);
		const outside = join(home, "outside.txt");
		writeFileSync(outside, "outside");
		const session = loadFileTools({ sandbox: { enabled: true, profile: "custom" } });
		await session.start();
		await expect(session.execute("read", { path: outside })).rejects.toThrow("custom profile's readable area");
		await session.handlers.session_shutdown({ reason: "quit" }, session.ctx);
	});

	it("reports unsupported filesystem globs in /sandbox and refuses bash and monitor", async () => {
		engine.getLinuxGlobPatternWarnings = () => [join(dir, "**/.env*")];
		const { start, command, notes, call } = load({
			sandbox: { enabled: true },
			permissions: { deny: ["Write(**/.env*)"] },
		});
		await start();
		notes.length = 0;
		await command("status");
		const reason = expect.stringMatching(/Sandbox cannot run.*\*\*\/\.env\*.*literal path/);
		expect(notes).toEqual([reason]);
		for (const tool of ["bash", "monitor"]) {
			expect(await call(tool)).toEqual({ block: true, reason });
		}
	});

	it("enables immediately and preserves global settings and sandbox policy", async () => {
		const settings = { theme: "system", sandbox: { enabled: false, network: { allowedDomains: ["github.com"] } } };
		const { start, command, ctx, notes } = load(settings);
		await start();
		await command("on");
		expect(ctx.waitForIdle).toHaveBeenCalledOnce();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		expect(engine.configs[0].network.allowedDomains).toEqual(["github.com"]);
		expect(JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"))).toEqual({
			...settings,
			sandbox: { ...settings.sandbox, enabled: true },
		});
		expect(notes.at(-1)).toContain("Saved globally");
	});

	it("disables immediately and retains the policy for the next activation", async () => {
		const settings = { sandbox: { enabled: true, filesystem: { denyRead: ["secret"] } } };
		const { start, command } = load(settings);
		await start();
		await command("off");
		expect(sandboxStatus()).toEqual({ kind: "off" });
		expect(engine.resets).toBe(1);
		expect(JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"))).toEqual({
			sandbox: { ...settings.sandbox, enabled: false },
		});
	});

	it("keeps user file-tool rules while the sandbox handles its own credential protection", async () => {
		const registerTool = vi.fn<(tool: RegisteredTool) => void>();
		const { handlers, ctx, events, command } = load(
			{ permissions: { deny: ["Read(notes.txt)", "Edit(notes.txt)"] } },
			registerTool,
		);
		const permission = loadPermissions(ctx, events);
		const event: SessionStartEvent = { type: "session_start", reason: "startup" };
		await permission.start(event);
		await handlers.session_start(event, ctx);
		const credential = join(getAgentDir(), "auth.json");
		writeFileSync(credential, "test credential");

		expect(registerTool.mock.calls.map(([tool]) => tool.name)).toEqual(["find", "grep"]);
		expect(await permission.call("read", credential)).toBeUndefined();
		expect(await permission.call("read", "notes.txt")).toMatchObject({ block: true });
		expect(await permission.call("edit", "notes.txt")).toMatchObject({ block: true });
		await command("on");
		expect(await permission.call("write", ".pi/settings.json")).toBeUndefined();
		expect(await permission.call("read", credential)).toBeUndefined();
		expect(await permission.call("read", "notes.txt")).toMatchObject({ block: true });
		expect(await permission.call("edit", "notes.txt")).toMatchObject({ block: true });
		expect(registerTool.mock.calls.map(([tool]) => tool.name).sort()).toEqual([
			"edit",
			"find",
			"grep",
			"ls",
			"read",
			"write",
		]);
		const read = registerTool.mock.calls.find(([tool]) => tool.name === "read")?.[0];
		if (!read) throw new Error("Expected a registered read tool");
		const context = { cwd: dir } as ExtensionToolContext;
		const readCredential = () => read.execute("read", { path: credential }, undefined, undefined, context);
		await expect(readCredential()).rejects.toThrow("credential file");
		await command("off");
		expect(await readCredential()).toMatchObject({ content: [{ type: "text", text: "test credential" }] });
	});

	it("uses confined write and edit when on and pi's operations when off", async () => {
		const registerTool = vi.fn<(tool: RegisteredTool) => void>();
		const wrapped = vi.fn(async (command: string) => command);
		engine.wrapWithSandbox = wrapped;
		const { ctx, start, command, events } = load({ permissions: { deny: ["Write(notes.txt)"] } }, registerTool);
		const permission = loadPermissions(ctx, events);
		await permission.start({ type: "session_start", reason: "startup" });
		await start();
		expect(registerTool.mock.calls.map(([tool]) => tool.name)).toEqual(["find", "grep"]);

		await command("on");
		expect(await permission.call("write", ".pi/settings.json")).toBeUndefined();
		expect(await permission.call("write", "notes.txt")).toMatchObject({ block: true });
		const write = registerTool.mock.calls.find(([tool]) => tool.name === "write")?.[0];
		const edit = registerTool.mock.calls.find(([tool]) => tool.name === "edit")?.[0];
		if (!write || !edit) throw new Error("Expected both file tools");
		const context = { cwd: dir } as ExtensionToolContext;
		const writeFile = (content: string) =>
			write.execute("write", { path: "file.txt", content }, undefined, undefined, context);
		const editFile = (from: string, to: string) =>
			edit.execute(
				"edit",
				{ path: "file.txt", edits: [{ oldText: from, newText: to }] },
				undefined,
				undefined,
				context,
			);
		await writeFile("on");
		await editFile("on", "confined");
		expect(wrapped).toHaveBeenCalledTimes(2);
		expect(readFileSync(join(dir, "file.txt"), "utf8")).toBe("confined");

		await command("off");
		await writeFile("off");
		await editFile("off", "stock");
		expect(wrapped).toHaveBeenCalledTimes(2);
		expect(readFileSync(join(dir, "file.txt"), "utf8")).toBe("stock");

		engine.checkDependencies = () => ({ errors: ["runtime missing"], warnings: [] });
		await command("on");
		await expect(writeFile("refused")).rejects.toThrow("runtime missing");
		await expect(editFile("stock", "refused")).rejects.toThrow("runtime missing");
		expect(readFileSync(join(dir, "file.txt"), "utf8")).toBe("stock");
	});

	it("keeps policy-checked reads available when the runtime cannot start", async () => {
		engine.checkDependencies = () => ({ errors: ["runtime missing"], warnings: [] });
		writeFileSync(join(dir, "visible.txt"), "visible content");
		mkdirSync(join(dir, "private"));
		writeFileSync(join(dir, "private", "hidden.txt"), "hidden content");
		const { start, execute, call, command, notes } = loadFileTools({
			sandbox: { enabled: true, filesystem: { denyRead: ["private"] } },
		});
		await start();

		expect((await execute("read", { path: "visible.txt" })).content).toEqual([
			{ type: "text", text: "visible content" },
		]);
		for (const name of ["ls", "find"]) {
			const result = await execute(name, { pattern: "*.txt" });
			expect(result.content).toEqual([{ type: "text", text: "visible.txt" }]);
			await expect(execute(name, { path: "private", pattern: "*.txt" })).rejects.toThrow("filesystem.denyRead");
		}
		await expect(execute("read", { path: "private/hidden.txt" })).rejects.toThrow("filesystem.denyRead");
		await expect(execute("grep", { pattern: "visible" })).rejects.toThrow("runtime missing");
		for (const name of ["bash", "monitor"]) {
			expect(await call(name)).toMatchObject({ block: true, reason: expect.stringContaining("runtime missing") });
		}
		await command("status");
		expect(notes.at(-1)).toContain("read, ls and find still use the sandbox policy");
	});

	it("shows status without writing or waiting, including without a UI", async () => {
		const { start, command, ctx, notes } = load({});
		await start();
		ctx.hasUI = false;
		await command();
		expect(notes).toEqual(["Sandbox: off."]);
		expect(ctx.waitForIdle).not.toHaveBeenCalled();
		expect(ctx.ui.select).not.toHaveBeenCalled();
		expect(readFileSync(join(getAgentDir(), "settings.json"), "utf8")).toBe("{}");
	});

	it("opens a menu and does nothing on cancellation", async () => {
		const { start, command, ctx } = load({});
		await start();
		await command();
		expect(ctx.ui.select).toHaveBeenCalledOnce();
		expect(ctx.waitForIdle).not.toHaveBeenCalled();
		ctx.ui.select.mockResolvedValue("Turn on");
		await command();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
	});

	it("rejects unknown actions and completes known subcommands", async () => {
		const { command, commands, notes, ctx } = load({});
		await command("oops");
		expect(notes).toEqual([expect.stringContaining("/sandbox <allow|revoke> <path|env NAME> [--folder]")]);
		expect(ctx.waitForIdle).not.toHaveBeenCalled();
		expect(commands.sandbox.getArgumentCompletions("o")).toEqual([
			{ value: "on", label: "on" },
			{ value: "off", label: "off" },
		]);
	});

	it("does not overwrite malformed settings or change the runtime on save failure", async () => {
		const { start, command, notes } = load({ sandbox: { enabled: true } });
		await start();
		const path = join(getAgentDir(), "settings.json");
		writeFileSync(path, "{ broken");
		await command("off");
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		expect(readFileSync(path, "utf8")).toBe("{ broken");
		expect(notes.at(-1)).toContain("Could not save sandbox settings");
	});

	it("keeps commands blocked and reports an activation failure", async () => {
		const { start, command, call, notes } = load({ sandbox: { credential: {} } });
		await start();
		await command("on");
		expect(sandboxStatus().kind).toBe("unavailable");
		expect(notes.at(-1)).toContain("sandbox.credential");
		expect(await call("powershell")).toMatchObject({ block: true });
		await command("status");
		expect(notes.at(-1)).toContain("cannot run");
	});

	it("stays off without sandbox.enabled, and leaves powershell alone", async () => {
		const { start, call, notes } = load({});
		await start();
		expect(sandboxStatus()).toEqual({ kind: "off" });
		expect(await call("powershell")).toBeUndefined();
		expect(notes).toEqual([]);
	});

	it("ignores a project's sandbox settings", async () => {
		const { start } = load({});
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ sandbox: { enabled: true } }));
		await start();
		expect(sandboxStatus()).toEqual({ kind: "off" });
	});

	it("starts with the deny rules' paths, and blocks powershell", async () => {
		const { start, call } = load({
			sandbox: { enabled: true, network: { allowedDomains: ["github.com"] } },
			permissions: { deny: ["Read(**/.env*)"] },
		});
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		await start();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		expect(engine.configs[0].filesystem.denyRead).toEqual([join(dir, "**/.env*")]);
		expect(engine.configs[0].filesystem.allowWrite[0]).toBe(dir);
		expect(engine.configs[0].network.allowedDomains).toEqual(["github.com"]);
		expect(await call("powershell")).toEqual({
			block: true,
			reason: "The sandbox is on and powershell does not run inside it; use bash.",
		});
		expect(await call("bash")).toBeUndefined();
	});

	it("blocks bash while no wrapped bash is loaded, and allows it once one is", async () => {
		const { start, call } = load({ sandbox: { enabled: true } });
		await start();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		expect(await call("bash")).toEqual({
			block: true,
			reason:
				"The sandbox is on but bluclawd's bash, which runs inside it, is not loaded; enable bluclawd's background-bash extension.",
		});
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		expect(await call("bash")).toBeUndefined();
	});

	it("blocks bash after a reload that no longer loads background-bash", async () => {
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		const { start, call } = load({ sandbox: { enabled: true } });
		await start();
		expect(await call("bash")).toMatchObject({ block: true });
	});

	it("leaves bash alone while the sandbox is off", async () => {
		const { start, call } = load({});
		await start();
		expect(await call("bash")).toBeUndefined();
	});

	it("marks the sandbox unavailable when starting it throws", async () => {
		const { start, ctx, notes } = load({ sandbox: { enabled: true } });
		ctx.isProjectTrusted = () => {
			throw new Error("boom");
		};
		await start();
		expect(sandboxStatus()).toEqual({ kind: "unavailable", reason: "boom" });
		expect(notes).toHaveLength(1);
		expect(notes[0]).toContain("boom");
	});

	it("refuses shells and every file tool when pi cannot parse the global settings", async () => {
		const { start, call, execute } = loadFileTools({ sandbox: { enabled: true } });
		const path = join(getAgentDir(), "settings.json");
		const exec = vi.fn(async () => ({ exitCode: 0 }));
		const wrapped = wrapExec(exec, () => undefined);
		await start();
		writeFileSync(path, "{ not json");
		await start("reload");
		const bash = await call("bash");
		if (!bash?.block) await wrapped("printf ticket-9", dir, { onData: () => {} });
		expect(exec).not.toHaveBeenCalled();
		for (const result of [bash, await call("monitor")]) {
			expect(result).toMatchObject({ block: true, reason: expect.stringContaining(path) });
		}
		for (const name of ["read", "ls", "find", "grep", "write", "edit"]) {
			expect(await call(name)).toMatchObject({ block: true, reason: expect.stringContaining(path) });
			await expect(execute(name, {})).rejects.toThrow(path);
		}
		expect(await call("powershell")).toBeUndefined();
	});

	it.each([
		["global", { invalid: true }],
		["project", { invalid: true }],
		["global", "Write(notes.txt)"],
		["project", ["Write(notes.txt)", false]],
	])("refuses shells and file tools with the sandbox on and a bad %s deny list (%j)", async (scope, deny) => {
		const { start, call } = load({ sandbox: { enabled: true } });
		const settings = { sandbox: { enabled: true }, permissions: { deny } };
		mkdirSync(join(dir, ".pi"));
		const path = join(scope === "global" ? getAgentDir() : join(dir, ".pi"), "settings.json");
		writeFileSync(path, JSON.stringify(settings));
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		await start();
		for (const tool of ["bash", "monitor", "read", "ls", "find", "grep", "write", "edit"]) {
			const result = await call(tool);
			expect(result).toMatchObject({ block: true, reason: expect.stringContaining(path) });
			expect(result.reason).toContain("permissions.deny is not a list of rules");
		}
	});

	it("refuses bash and monitor with the sandbox on when trusted project settings cannot be parsed", async () => {
		const { start, call } = load({ sandbox: { enabled: true } });
		mkdirSync(join(dir, ".pi"));
		const path = join(dir, ".pi", "settings.json");
		writeFileSync(path, "{ not json");
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		await start();
		for (const tool of ["bash", "monitor"]) {
			const result = await call(tool);
			expect(result).toMatchObject({ block: true, reason: expect.stringContaining(path) });
			expect(result.reason).toContain("could not be read or parsed");
		}
	});

	it("allows bash and monitor with the sandbox on and broken untrusted project settings", async () => {
		const { start, call, ctx, notes } = load({ sandbox: { enabled: true } });
		ctx.isProjectTrusted = () => false;
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), "{ not json");
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		await start();
		expect(notes).toEqual([]);
		expect(await call("bash")).toBeUndefined();
		expect(await call("monitor")).toBeUndefined();
	});

	it.each([{ deny: { invalid: true } }, { deny: "Write(notes.txt)" }, { deny: ["Write(notes.txt)", false] }])(
		"warns about a bad deny list ($deny) with the sandbox off",
		async ({ deny }) => {
			const { start, call, ctx, notes, events } = load({ sandbox: { enabled: false }, permissions: { deny } });
			const policy = loadPermissions(ctx, events);
			await start();
			await policy.start({ type: "session_start", reason: "startup" });
			expect(notes).toContain("global permissions.deny is not a list of rules: none of it is in effect");
			expect(await policy.call("write", "notes.txt")).toBeUndefined();
			expect(await call("bash")).toBeUndefined();
			expect(await call("monitor")).toBeUndefined();
		},
	);

	it("allows protected paths with filesystem protection off and reports the opt-out for all tools", async () => {
		const { start, command, execute, notes } = loadFileTools({
			sandbox: { enabled: true, filesystem: { disabled: true }, network: { allowedDomains: ["github.com"] } },
		});
		const credential = join(getAgentDir(), "auth.json");
		writeFileSync(credential, "test credential");
		await start();

		await execute("write", { path: ".pi/x", content: "unconfined" });
		expect(readFileSync(join(dir, ".pi", "x"), "utf8")).toBe("unconfined");
		expect((await execute("read", { path: credential })).content).toEqual([
			{ type: "text", text: "test credential" },
		]);
		await command("status");
		expect(notes.at(-1)).toContain("Filesystem protection is off for all tools");
		expect(engine.configs[0]?.filesystem.disabled).toBe(true);
		expect(engine.configs[0]?.network.allowedDomains).toEqual(["github.com"]);
	});

	it("keeps the filesystem opt-out for reads if the runtime cannot start", async () => {
		engine.checkDependencies = () => ({ errors: ["runtime missing"], warnings: [] });
		const { start, command, execute, notes } = loadFileTools({
			sandbox: { enabled: true, filesystem: { disabled: true } },
		});
		const credential = join(getAgentDir(), "auth.json");
		writeFileSync(credential, "test credential");
		await start();

		expect((await execute("read", { path: credential })).content).toEqual([
			{ type: "text", text: "test credential" },
		]);
		await expect(execute("write", { path: ".pi/x", content: "refused" })).rejects.toThrow("runtime missing");
		await command("status");
		expect(notes.at(-1)).toContain("Filesystem protection is off for all tools");
	});

	it("restores bash and monitor on reload after fixing global settings", async () => {
		const broken = load({});
		writeFileSync(join(getAgentDir(), "settings.json"), "{ not json");
		await broken.start();
		expect(await broken.call("bash")).toMatchObject({ block: true });

		const fixed = load({ sandbox: { enabled: true } });
		wrapExec(
			async () => ({ exitCode: 0 }),
			() => undefined,
		);
		await fixed.start("reload");
		expect(await fixed.call("bash")).toBeUndefined();
		expect(await fixed.call("monitor")).toBeUndefined();
		expect(await fixed.call("powershell")).toMatchObject({ block: true });
	});

	it("still warns when permissions read the same session_start's settings first", async () => {
		const { handlers, ctx, events, notes } = load({});
		const permission = loadPermissions(ctx, events);
		writeFileSync(join(getAgentDir(), "settings.json"), "{ not json");
		const event: SessionStartEvent = { type: "session_start", reason: "startup" };
		await permission.start(event);
		await handlers.session_start(event, ctx);
		const path = join(getAgentDir(), "settings.json");
		expect(notes).toEqual([
			`${path} could not be read: its deny rules are not in effect`,
			`Sandbox cannot run: ${path} could not be read or parsed. The model's shell and file tools are refused.`,
		]);
	});

	it("warns once when the sandbox cannot run, or its settings are wrong", async () => {
		engine.checkDependencies = () => ({ errors: ["socat not installed"], warnings: [] });
		const missing = load({ sandbox: { enabled: true } });
		await missing.start();
		expect(missing.notes).toHaveLength(1);
		expect(missing.notes[0]).toContain("Sandbox cannot run: socat not installed");
		expect(missing.notes[0]).toContain("read, ls and find still use the sandbox policy");

		await stopSandbox();
		const wrong = load({ sandbox: { enabled: "yes" } });
		await wrong.start();
		expect(sandboxStatus()).toEqual({ kind: "unavailable", reason: "sandbox.enabled is not true or false" });
		expect(wrong.notes[0]).toContain("sandbox.enabled is not true or false");
	});

	it("warns when the sandbox runs but cannot reap a command's descendants", async () => {
		reaper.problem = "the Command Line Tools are not installed";
		const ready = load({ sandbox: { enabled: true } });
		await ready.start();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		expect(ready.notes).toHaveLength(1);
		expect(ready.notes[0]).toContain("the Command Line Tools are not installed");
		expect(ready.notes[0]).toContain("descendants");

		await stopSandbox();
		const off = load({});
		await off.start();
		expect(off.notes).toEqual([]);

		engine.checkDependencies = () => ({ errors: ["socat not installed"], warnings: [] });
		const unavailable = load({ sandbox: { enabled: true } });
		await unavailable.start();
		expect(unavailable.notes).toHaveLength(1);
		expect(unavailable.notes[0]).toContain("socat not installed");
	});

	it("cannot run with a key srt does not know, so a misspelled protection never goes missing", async () => {
		const { start, call, execute, notes } = loadFileTools({
			sandbox: { enabled: true, credential: { envVars: [] } },
		});
		await start();
		await expect(execute("ls", {})).rejects.toThrow("sandbox.credential is not a sandbox setting");
		expect(await call("read")).toMatchObject({
			block: true,
			reason: expect.stringContaining("sandbox.credential is not a sandbox setting"),
		});
		expect(notes[0]).toContain("sandbox.credential is not a sandbox setting");
		expect(engine.configs).toEqual([]);
		expect(await call("powershell")).toMatchObject({ block: true });
	});

	it("stops when a later session start no longer enables it", async () => {
		const { start } = load({ sandbox: { enabled: true } });
		await start();
		expect(sandboxStatus()).toEqual({ kind: "ready" });
		writeFileSync(join(getAgentDir(), "settings.json"), "{}");
		await start();
		expect(engine.resets).toBe(1);
		expect(sandboxStatus()).toEqual({ kind: "off" });
	});

	it("stops on quit only; another session start updates the config", async () => {
		const { start, handlers, ctx } = load({ sandbox: { enabled: true } });
		await start();
		await handlers.session_shutdown({ type: "session_shutdown", reason: "new" }, ctx);
		expect(engine.resets).toBe(0);
		await start();
		expect(engine.configs).toHaveLength(2);
		await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
		expect(engine.resets).toBe(1);
		expect(sandboxStatus()).toEqual({ kind: "off" });
	});
});
