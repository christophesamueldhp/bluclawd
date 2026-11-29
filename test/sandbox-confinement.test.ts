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
import { basename, dirname, join, resolve } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSandbox } from "../ext/sandbox/config.ts";
import { createConfinement } from "../ext/sandbox/confinement.ts";
import { startSandbox, stopSandbox } from "../ext/sandbox/runtime.ts";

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
	let tools: ReturnType<typeof createConfinement>["fileTools"];

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-files-")));
		cwd = mkdtempSync(join(root, "workspace-"));
		agentDir = mkdtempSync(join(root, "agent-"));
		process.chdir(cwd);
		const setting = parseSandbox({
			enabled: true,
			filesystem: { denyRead: ["private", "**/*.hidden"], allowRead: [".", "private/visible.txt"] },
		});
		if (setting.kind !== "on") throw new Error("Expected an enabled sandbox");
		const confinement = createConfinement({
			settings: setting.settings,
			denyRules: [],
			workspace: { cwd, tmp: mkdtempSync(join(root, "temp-")) },
			ownAgentDirs: [agentDir],
		});
		tools = confinement.fileTools;
		expect(await startSandbox(confinement.config, async () => false)).toEqual({ kind: "ready" });
	});

	afterAll(async () => {
		await stopSandbox();
		process.chdir(originalCwd);
		if (root) rmSync(root, { force: true, recursive: true });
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
