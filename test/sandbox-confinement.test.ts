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
import { dirname, join, resolve } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import {
	createEditToolDefinition,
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
	let tools: ReturnType<typeof createConfinement>["fileTools"];

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-files-")));
		cwd = mkdtempSync(join(root, "workspace-"));
		process.chdir(cwd);
		const setting = parseSandbox({ enabled: true });
		if (setting.kind !== "on") throw new Error("Expected an enabled sandbox");
		const confinement = createConfinement({
			settings: setting.settings,
			denyRules: [],
			workspace: { cwd, tmp: mkdtempSync(join(root, "temp-")) },
		});
		tools = confinement.fileTools;
		expect(await startSandbox(confinement.config, async () => false)).toEqual({ kind: "ready" });
	});

	afterAll(async () => {
		await stopSandbox();
		process.chdir(originalCwd);
		if (root) rmSync(root, { force: true, recursive: true });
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
