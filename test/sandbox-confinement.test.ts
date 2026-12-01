import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseSandbox } from "../ext/sandbox/config.ts";
import { createConfinement } from "../ext/sandbox/confinement.ts";
import type { SandboxRelease } from "../ext/sandbox/releases.ts";
import { runSandboxCommand, startConfinement, stopSandbox, wrapExec } from "../ext/sandbox/runtime.ts";

const supported =
	SandboxManager.isSupportedPlatform() &&
	SandboxManager.checkDependencies().errors.length === 0 &&
	(process.platform !== "darwin" ||
		spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"]).status === 0);

describe.skipIf(!supported)("confined file tools, for real", () => {
	const originalCwd = process.cwd();
	let root: string;
	let cwd: string;
	let agentDir: string;
	let home: string;
	let tmp: string;
	let tools: ReturnType<typeof createConfinement>["fileTools"];

	async function configure(
		defaultSecrets: boolean,
		releases: readonly SandboxRelease[] = [],
		denyRules: string[] = [],
	) {
		const setting = parseSandbox({
			enabled: true,
			defaultSecrets,
			filesystem: { denyRead: ["private", "**/*.hidden"], allowRead: [".", "private/visible.txt"] },
		});
		if (setting.kind !== "on") throw new Error("Expected an enabled sandbox");
		const confinement = createConfinement({
			settings: setting.settings,
			denyRules,
			releases,
			workspace: { cwd, tmp },
			home,
			ownAgentDirs: [agentDir],
		});
		tools = confinement.fileTools;
		expect(await startConfinement(confinement, async () => false)).toEqual({ kind: "ready" });
	}

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-files-")));
		cwd = mkdtempSync(join(root, "workspace-"));
		agentDir = mkdtempSync(join(root, "agent-"));
		home = mkdtempSync(join(root, "home-"));
		tmp = mkdtempSync(join(root, "temp-"));
		process.chdir(cwd);
		await configure(true);
	});

	afterAll(async () => {
		await stopSandbox();
		process.chdir(originalCwd);
		if (root) rmSync(root, { force: true, recursive: true });
	});

	it("writes and searches inside the sandbox when which is slow to resolve the shell", async () => {
		const bin = mkdtempSync(join(root, "bin-"));
		writeFileSync(
			join(bin, "which"),
			'#!/bin/sh\ncase "$1" in /bin/sh|/bin/bash) exec /bin/sleep 2 ;; esac\nexec /usr/bin/which "$@"\n',
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));

		const context = { cwd } as ExtensionToolContext;
		const path = "slow-shell-lookup.txt";
		const content = "sandboxed file tools";
		await tools.write.execute("write", { path, content }, undefined, undefined, context);
		expect(readFileSync(join(cwd, path), "utf8")).toBe(content);
		const result = await tools.grep.execute("grep", { path, pattern: content }, undefined, undefined, context);
		expect(result.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining(content) }));
	});

	it("keeps an existing default secret from the shell and file tools", async () => {
		const context = { cwd } as ExtensionToolContext;
		const path = join(cwd, ".env");
		writeFileSync(path, "KEY=secret\n");

		await expect(tools.read.execute("read", { path }, undefined, undefined, context)).rejects.toThrow(
			"default secret",
		);
		const hidden = await runSandboxCommand(["/bin/cat", path], cwd);
		expect(hidden.exitCode).toBe(1);
		expect(hidden.stdout.toString()).not.toContain("KEY=secret");
		for (const path of [
			join(cwd, "hidden", ".git", "private.pem"),
			join(cwd, "node_modules", "private.key"),
			join(home, ".aws", "credentials"),
		]) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "private fixture");
			const result = await runSandboxCommand(["/bin/cat", path], cwd);
			expect(result.exitCode).toBe(1);
			expect(result.stdout.toString()).not.toContain("private fixture");
		}
	});

	it("lists secret filenames, hides their contents from grep and refuses secret writes", async () => {
		const context = { cwd } as ExtensionToolContext;
		const secret = "BLUCLAWD_DEFAULT_SECRET_TEST";
		const nested = join(cwd, "sub", "dir", "x.pem");
		const ssh = join(home, ".ssh", "config");
		mkdirSync(dirname(nested), { recursive: true });
		mkdirSync(dirname(ssh), { recursive: true });
		writeFileSync(nested, secret);
		writeFileSync(ssh, secret);
		writeFileSync(join(cwd, ".env"), secret);

		await expect(tools.read.execute("read", { path: nested }, undefined, undefined, context)).rejects.toThrow(
			"default secret",
		);
		await expect(
			tools.grep.execute("grep", { path: nested, pattern: secret }, undefined, undefined, context),
		).rejects.toThrow("default secret");
		const search = await tools.grep.execute("grep", { pattern: secret }, undefined, undefined, context);
		expect(search.content).toEqual([{ type: "text", text: "No matches found" }]);
		const listing = await tools.ls.execute("ls", { path: "." }, undefined, undefined, context);
		expect(listing.content).toContainEqual(expect.objectContaining({ text: expect.stringMatching(/^\.env$/m) }));
		const matches = await tools.find.execute("find", { pattern: "x.pem" }, undefined, undefined, context);
		expect(matches.content).toEqual([{ type: "text", text: "sub/dir/x.pem" }]);
		const homeListing = await tools.ls.execute("ls", { path: home }, undefined, undefined, context);
		expect(homeListing.content).not.toContainEqual(
			expect.objectContaining({ text: expect.stringContaining(".ssh") }),
		);
		await expect(tools.ls.execute("ls", { path: dirname(ssh) }, undefined, undefined, context)).rejects.toThrow(
			"default secret",
		);
		await expect(
			tools.write.execute("write", { path: ".env", content: "changed" }, undefined, undefined, context),
		).rejects.toThrow("default secret");
		await expect(
			tools.edit.execute(
				"edit",
				{ path: ssh, edits: [{ oldText: secret, newText: "changed" }] },
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("default secret");
		expect(readFileSync(join(cwd, ".env"), "utf8")).toBe(secret);
		expect(readFileSync(ssh, "utf8")).toBe(secret);
	});

	it("lets the file tools read and edit environment templates", async () => {
		const context = { cwd } as ExtensionToolContext;
		for (const path of [".env.example", ".env.sample", ".env.template"]) {
			writeFileSync(join(cwd, path), "KEY=example\n");
			expect((await tools.read.execute("read", { path }, undefined, undefined, context)).content).toEqual([
				{ type: "text", text: "KEY=example\n" },
			]);
			expect((await runSandboxCommand(["/bin/cat", path], cwd)).stdout.toString()).toBe("KEY=example\n");
			await tools.edit.execute(
				"edit",
				{ path, edits: [{ oldText: "example", newText: "placeholder" }] },
				undefined,
				undefined,
				context,
			);
			expect(readFileSync(join(cwd, path), "utf8")).toBe("KEY=placeholder\n");
		}
	});

	it("opens default secrets after opting out and still protects bluclawd's credential files", async () => {
		const context = { cwd } as ExtensionToolContext;
		writeFileSync(join(cwd, ".env"), "open fixture");
		try {
			await configure(false);
			expect((await tools.read.execute("read", { path: ".env" }, undefined, undefined, context)).content).toEqual([
				{ type: "text", text: "open fixture" },
			]);
			const env = await runSandboxCommand(["/bin/cat", ".env"], cwd);
			expect(env.stdout.toString()).toBe("open fixture");
			for (const name of ["auth.json", "bluclawd/accounts.json"]) {
				const path = join(agentDir, name);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, "mandatory fixture");
				await expect(tools.read.execute("read", { path }, undefined, undefined, context)).rejects.toThrow(
					"credential file",
				);
				const hidden = await runSandboxCommand(["/bin/cat", path], cwd);
				expect(hidden.exitCode).toBe(1);
				expect(hidden.stdout.toString()).not.toContain("mandatory fixture");
			}
		} finally {
			await configure(true);
		}
	});

	it("opens home and project secrets in both interfaces while preserving other denies", async () => {
		const context = { cwd } as ExtensionToolContext;
		const gh = join(home, ".config", "gh", "hosts.yml");
		const explicit = join(cwd, "private", ".env.explicit");
		const ruled = join(cwd, ".env.ruled");
		const released = join(cwd, ".env.release");
		const hidden = join(cwd, ".env.retained");
		const auth = join(agentDir, "auth.json");
		mkdirSync(dirname(gh), { recursive: true });
		mkdirSync(dirname(explicit), { recursive: true });
		for (const path of [gh, explicit, ruled, released, hidden, auth]) writeFileSync(path, "secret fixture");

		try {
			await configure(
				true,
				[
					{ kind: "home-secret", name: ".config/gh" },
					{ kind: "project-secret", path: ".env.release" },
					{ kind: "project-secret", path: "private/.env.explicit" },
					{ kind: "project-secret", path: ".env.ruled" },
				],
				["Read(.env.ruled)"],
			);
			for (const path of [gh, released]) {
				expect((await tools.read.execute("read", { path }, undefined, undefined, context)).content).toEqual([
					{ type: "text", text: "secret fixture" },
				]);
				expect((await runSandboxCommand(["/bin/cat", path], cwd)).stdout.toString()).toBe("secret fixture");
			}
			await tools.write.execute(
				"write",
				{ path: released, content: "changed fixture" },
				undefined,
				undefined,
				context,
			);
			expect(readFileSync(released, "utf8")).toBe("changed fixture");
			for (const [path, reason] of [
				[explicit, "sandbox.filesystem.denyRead"],
				[ruled, "deny rule: Read(.env.ruled)"],
				[hidden, "default secret"],
				[auth, "credential file"],
			]) {
				await expect(tools.read.execute("read", { path }, undefined, undefined, context)).rejects.toThrow(reason);
				const result = await runSandboxCommand(["/bin/cat", path], cwd);
				expect(result.exitCode).toBe(1);
				expect(result.stdout.toString()).toBe("");
			}
		} finally {
			await configure(true);
		}
	});

	it("releases a protected path for writes in the shell and file tools", async () => {
		const context = { cwd } as ExtensionToolContext;
		const path = ".vscode/settings.json";
		const write = () =>
			tools.write.execute("write", { path, content: "editor fixture" }, undefined, undefined, context);
		await expect(write()).rejects.toThrow("/sandbox allow .vscode");
		try {
			const release = [{ kind: "protected", name: ".vscode" }] satisfies SandboxRelease[];
			await configure(true, release);
			await write();
			const command = await runSandboxCommand(
				["/bin/sh", "-c", "printf 'shell fixture' >> .vscode/settings.json"],
				cwd,
			);
			expect(command.exitCode, command.stderr).toBe(0);
			expect(readFileSync(join(cwd, path), "utf8")).toBe("editor fixtureshell fixture");
			await configure(true, release, ["Write(.vscode/denied.json)"]);
			expect((await runSandboxCommand(["/bin/sh", "-c", "touch .vscode/denied.json"], cwd)).exitCode).not.toBe(0);
			expect(existsSync(join(cwd, ".vscode", "denied.json"))).toBe(false);
		} finally {
			await configure(true);
		}
	});

	it.skipIf(process.platform !== "linux")("hides a secret created by the previous shell command", async () => {
		const path = join(cwd, ".env.created");
		const created = await runSandboxCommand(["/bin/sh", "-c", 'printf created > "$1"', "test", path], cwd);
		expect(created.exitCode, created.stderr).toBe(0);
		expect(readFileSync(path, "utf8")).toBe("created");
		const next = await runSandboxCommand(["/bin/cat", path], cwd);
		expect(next.exitCode).toBe(1);
		expect(next.stdout.toString()).not.toContain("created");
		const updated = await runSandboxCommand(["/bin/sh", "-c", 'printf changed > "$1"', "test", path], cwd);
		expect(updated.exitCode).not.toBe(0);
		expect(readFileSync(path, "utf8")).toBe("created");
	});

	it("strips credential variables only while the shell is sandboxed", async () => {
		const exec = wrapExec(createLocalBashOperations({ shellPath: "/bin/sh" }).exec, () => "/bin/sh");
		const env = {
			PATH: "/usr/bin:/bin",
			GH_TOKEN: "gh-fixture",
			NPM_TOKEN: "npm-fixture",
			PGPASSWORD: "pg-fixture",
			EXA_API_KEY: "exa-fixture",
		};
		const shellEnv = async () => {
			const chunks: Buffer[] = [];
			const result = await exec("/usr/bin/env", cwd, { env, onData: (data) => chunks.push(data) });
			expect(result.exitCode).toBe(0);
			return Buffer.concat(chunks).toString();
		};
		const sandboxed = await shellEnv();
		expect(sandboxed).toContain(`PATH=${env.PATH}`);
		expect(sandboxed).not.toMatch(/^(?:GH_TOKEN|NPM_TOKEN|PGPASSWORD|EXA_API_KEY)=/m);
		try {
			await configure(true, [{ kind: "env", name: "GH_TOKEN" }]);
			const released = await shellEnv();
			expect(released).toContain(`GH_TOKEN=${env.GH_TOKEN}`);
			expect(released).not.toMatch(/^(?:NPM_TOKEN|PGPASSWORD|EXA_API_KEY)=/m);
			await stopSandbox();
			const unconfined = await shellEnv();
			for (const [key, value] of Object.entries(env)) expect(unconfined).toContain(`${key}=${value}`);
		} finally {
			await configure(true);
		}
	});

	it("refuses to read either credential file directly or through a workspace symlink", async () => {
		const context = { cwd } as ExtensionToolContext;
		for (const name of ["auth.json", "bluclawd/accounts.json"]) {
			const path = join(agentDir, name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "test credential");
			const alias = join(cwd, basename(path));
			symlinkSync(path, alias);
			const alternate = join(dirname(path), basename(path).toUpperCase());
			for (const spelling of [path, alias, ...(existsSync(alternate) ? [alternate] : [])]) {
				await expect(tools.read.execute("read", { path: spelling }, undefined, undefined, context)).rejects.toThrow(
					"credential file",
				);
			}
		}
	});

	it("reads a user re-allowed file with pi's result while keeping its siblings hidden", async () => {
		const context = { cwd } as ExtensionToolContext;
		const stock = createReadToolDefinition(cwd);
		const path = join(cwd, "private", "visible.txt");
		const args = { path, offset: 2, limit: 1 };
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "first\nsecond\nthird\n");
		const expected = await stock.execute("read", args, undefined, undefined, context);
		expect(await tools.read.execute("read", args, undefined, undefined, context)).toEqual(expected);
		expect(tools.read.renderResult).toBe(stock.renderResult);
		const hidden = join(dirname(path), "hidden.txt");
		writeFileSync(hidden, "hidden");
		await expect(tools.read.execute("read", { path: hidden }, undefined, undefined, context)).rejects.toThrow(
			"filesystem.denyRead",
		);
	});

	it("lists visible entries with pi's result and refuses to list a hidden directory", async () => {
		const context = { cwd } as ExtensionToolContext;
		const stock = createLsToolDefinition(cwd);
		const path = join(cwd, "list");
		mkdirSync(path);
		writeFileSync(join(path, "visible.txt"), "visible");
		const expected = await stock.execute("ls", { path }, undefined, undefined, context);
		mkdirSync(join(cwd, "private"), { recursive: true });
		writeFileSync(join(path, "excluded.hidden"), "hidden");
		symlinkSync(join(cwd, "private"), join(path, "alias"));

		expect(await tools.ls.execute("ls", { path }, undefined, undefined, context)).toEqual(expected);
		expect(tools.ls.renderResult).toBe(stock.renderResult);
		await expect(
			tools.ls.execute("ls", { path: join(path, "alias") }, undefined, undefined, context),
		).rejects.toThrow("filesystem.denyRead");
	});

	it("finds visible matches but prunes directories hidden by the policy", async () => {
		const context = { cwd } as ExtensionToolContext;
		const stock = createFindToolDefinition(cwd);
		const visible = join(cwd, "find-visible");
		const hidden = join(cwd, "private");
		mkdirSync(visible);
		mkdirSync(hidden, { recursive: true });
		writeFileSync(join(visible, "result.match"), "visible");
		writeFileSync(join(hidden, "secret.match"), "hidden");
		symlinkSync(join(hidden, "secret.match"), join(visible, "alias.match"));
		expect(await tools.find.execute("find", { pattern: "*.match" }, undefined, undefined, context)).toEqual({
			content: [{ type: "text", text: "find-visible/result.match" }],
			details: undefined,
		});
		expect(tools.find.renderCall).toBe(stock.renderCall);
		expect(tools.find.renderResult).toBe(stock.renderResult);
		await expect(
			tools.find.execute("find", { path: hidden, pattern: "*" }, undefined, undefined, context),
		).rejects.toThrow("filesystem.denyRead");
	});

	it("greps inside the sandbox and keeps pi's match, context, limit and rendering", async () => {
		const context = { cwd } as ExtensionToolContext;
		const stock = createGrepToolDefinition(cwd);
		const args = { pattern: "needle", glob: "*.grep.txt", context: 1, limit: 1 };
		writeFileSync(join(cwd, "visible.grep.txt"), "before\nneedle\nafter\nneedle again\n");
		const expected = await stock.execute("grep", args, undefined, undefined, context);

		const hidden = join(cwd, "private");
		mkdirSync(hidden, { recursive: true });
		writeFileSync(join(hidden, "secret.grep.txt"), "secret needle\n");
		expect(await tools.grep.execute("grep", args, undefined, undefined, context)).toEqual(expected);
		const search = await tools.grep.execute("grep", { ...args, limit: 10 }, undefined, undefined, context);
		expect(search.content).toEqual([
			{
				type: "text",
				text: "visible.grep.txt-1- before\nvisible.grep.txt:2: needle\nvisible.grep.txt-3- after\nvisible.grep.txt:4: needle again",
			},
		]);
		expect(tools.grep.renderCall).toBe(stock.renderCall);
		expect(tools.grep.renderResult).toBe(stock.renderResult);
		await expect(
			tools.grep.execute("grep", { ...args, path: hidden }, undefined, undefined, context),
		).rejects.toThrow("filesystem.denyRead");
	});

	it("writes through the runtime with pi's result", async () => {
		const stock = createWriteToolDefinition(cwd);
		const context = { cwd } as ExtensionToolContext;
		const args = { path: "new directory/file's text.txt", content: "first line\n\0second line 🧪\n" };
		const expected = await stock.execute("stock", args, undefined, undefined, context);
		rmSync(join(cwd, "new directory"), { recursive: true });
		const actual = await tools.write.execute("confined", args, undefined, undefined, context);
		expect(actual).toEqual(expected);
		expect(tools.write.renderCall).toBe(stock.renderCall);
		expect(tools.write.renderResult).toBe(stock.renderResult);
		expect(readFileSync(join(cwd, args.path), "utf8")).toEqual(args.content);
	});

	it("edits with pi's diff and preserves the file's line endings", async () => {
		const stock = createEditToolDefinition(cwd);
		const context = { cwd } as ExtensionToolContext;
		const args = { path: "edit.txt", edits: [{ oldText: "first", newText: "changed" }] };
		const initial = "\uFEFFfirst\r\nsecond\r\n";
		const target = join(cwd, args.path);
		writeFileSync(target, initial);
		const expected = await stock.execute("stock", args, undefined, undefined, context);
		writeFileSync(target, initial);
		const actual = await tools.edit.execute("confined", args, undefined, undefined, context);
		expect(actual).toEqual(expected);
		expect(tools.edit.renderCall).toBe(stock.renderCall);
		expect(tools.edit.renderResult).toBe(stock.renderResult);
		expect(readFileSync(target, "utf8")).toBe("\uFEFFchanged\r\nsecond\r\n");
	});

	it("reports protected paths and the workspace limit, including through a symlink", async () => {
		const context = { cwd } as ExtensionToolContext;
		const outside = mkdtempSync(join(root, "outside-"));
		await expect(
			tools.write.execute("write", { path: ".pi/new.txt", content: "new\n" }, undefined, undefined, context),
		).rejects.toThrow("protected path .pi");
		expect(existsSync(join(cwd, ".pi"))).toBe(false);
		const cases = [
			{ path: ".pi/x", reason: "protected path .pi" },
			{ path: ".vscode/settings.json", reason: "protected path .vscode" },
			{ path: join(outside, "out.txt"), reason: "outside the workspace profile's writable area" },
		];
		for (const [index, { path, reason }] of cases.entries()) {
			const target = resolve(cwd, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, "before\n");
			const alias = `alias-${index}`;
			symlinkSync(target, join(cwd, alias));
			for (const spelling of [path, alias]) {
				await expect(
					tools.write.execute("write", { path: spelling, content: "after\n" }, undefined, undefined, context),
				).rejects.toThrow(reason);
				await expect(
					tools.edit.execute(
						"edit",
						{ path: spelling, edits: [{ oldText: "before", newText: "after" }] },
						undefined,
						undefined,
						context,
					),
				).rejects.toThrow(reason);
				expect(readFileSync(target, "utf8")).toBe("before\n");
			}
		}
	});
});

describe.skipIf(!supported)("sandbox profile access, for real", () => {
	const originalCwd = process.cwd();
	let root: string;
	let cwd: string;
	let temp: string;

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-profiles-")));
		cwd = join(root, "project");
		temp = join(root, "temp");
		for (const directory of [cwd, temp, join(root, "readonly"), join(root, "writable"), join(root, "outside")]) {
			mkdirSync(directory);
			writeFileSync(join(directory, "existing.txt"), basename(directory));
		}
		process.chdir(cwd);
	});

	afterAll(async () => {
		await stopSandbox();
		process.chdir(originalCwd);
		if (root) rmSync(root, { force: true, recursive: true });
	});

	async function activate(settings: Record<string, unknown>) {
		const setting = parseSandbox({ enabled: true, ...settings });
		if (setting.kind !== "on") throw new Error(`Expected an enabled sandbox: ${JSON.stringify(setting)}`);
		const confinement = createConfinement({
			settings: setting.settings,
			denyRules: [],
			workspace: { cwd, tmp: temp },
		});
		expect(await startConfinement(confinement, async () => false)).toEqual({ kind: "ready" });
		return confinement.fileTools;
	}

	const shell = (command: string, ...args: string[]) =>
		runSandboxCommand(["/bin/sh", "-c", command, "profile-test", ...args], cwd);

	it("read-only lets the shell write temp and stops the shell and file tools writing the project", async () => {
		const tools = await activate({ profile: "read-only", filesystem: { allowWrite: ["../outside", ".vscode"] } });
		const context = { cwd } as ExtensionToolContext;
		await expect(
			tools.write.execute("write", { path: "new.txt", content: "written" }, undefined, undefined, context),
		).rejects.toThrow("read-only profile");
		expect((await shell("echo refused > new.txt")).exitCode).not.toBe(0);
		expect(existsSync(join(cwd, "new.txt"))).toBe(false);
		const settings = join(cwd, ".vscode", "settings.json");
		mkdirSync(dirname(settings));
		writeFileSync(settings, "original");
		expect((await shell('echo refused > "$1"', settings)).exitCode).not.toBe(0);
		expect(readFileSync(settings, "utf8")).toBe("original");
		const outside = join(root, "outside", "new.txt");
		expect((await shell('echo refused > "$1"', outside)).exitCode).not.toBe(0);
		expect(existsSync(outside)).toBe(false);
		expect(await shell('echo accepted > "$TMPDIR/new.txt"')).toMatchObject({ exitCode: 0 });
		expect(readFileSync(join(temp, "new.txt"), "utf8")).toBe("accepted\n");
	});

	it("custom gives the shell and file tools read access to both lists and write access to the write list", async () => {
		const tools = await activate({
			profile: "custom",
			custom: { read: ["../readonly"], write: ["../writable"] },
			filesystem: { allowWrite: ["."] },
		});
		const context = { cwd } as ExtensionToolContext;
		for (const directory of ["project", "readonly", "writable", "temp"]) {
			const path = join(root, directory, "existing.txt");
			const result = await tools.read.execute("read", { path }, undefined, undefined, context);
			expect(result.content).toEqual([{ type: "text", text: directory }]);
			const cat = await shell('cat "$1"', path);
			expect(cat.exitCode, cat.stderr).toBe(0);
			expect(cat.stdout.toString()).toBe(directory);
		}
		const outside = join(root, "outside", "existing.txt");
		const alias = join(cwd, "alias.txt");
		symlinkSync(outside, alias);
		for (const path of [outside, alias]) {
			await expect(tools.read.execute("read", { path }, undefined, undefined, context)).rejects.toThrow(
				"outside the custom profile's readable area",
			);
			const result = await shell('cat "$1"', path);
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout.toString()).not.toContain("outside");
		}
		for (const directory of ["project", "readonly"]) {
			const path = join(root, directory, "blocked.txt");
			await expect(
				tools.write.execute("write", { path, content: "blocked" }, undefined, undefined, context),
			).rejects.toThrow("custom profile");
			expect((await shell('echo blocked > "$1"', path)).exitCode).not.toBe(0);
			expect(existsSync(path)).toBe(false);
		}
		const path = join(root, "writable", "new.txt");
		await tools.write.execute("write", { path, content: "accepted" }, undefined, undefined, context);
		expect(readFileSync(path, "utf8")).toBe("accepted");
		const commands = await shell("PATH=/opt/homebrew/bin:$PATH; node --version && git --version && rg --version");
		expect(commands.exitCode, commands.stderr).toBe(0);
	});

	it.each(["read-only", "workspace", "custom"])("keeps a protected project path unwritable in %s", async (profile) => {
		const tools = await activate({ profile, custom: { write: ["."] } });
		const path = join(cwd, ".pi", "settings.json");
		const context = { cwd } as ExtensionToolContext;
		await expect(
			tools.write.execute("write", { path, content: "{}" }, undefined, undefined, context),
		).rejects.toThrow("protected path .pi");
		expect((await shell('mkdir -p .pi && echo "{}" > "$1"', path)).exitCode).not.toBe(0);
		expect(existsSync(path)).toBe(false);
	});
});
