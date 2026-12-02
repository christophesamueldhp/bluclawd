import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversation, DEFAULT_EXTENSIONS, hasTmux, type RealPi, startRealPi, toolNames } from "./helpers/real-pi.ts";
import { piStartsTimeout } from "./helpers/run-timing.ts";

const EXTENSION = fileURLToPath(new URL("./fixtures/real-pi/extension-echo.ts", import.meta.url));
const MCP = fileURLToPath(new URL("./fixtures/real-pi/mcp-echo.mjs", import.meta.url));
const extensionTools = ["extension_echo", "mcp__echo__echo"];
const sessionExtensions = [
	"sandbox",
	"permissions",
	"background-bash",
	"memory",
	"checkpoints",
	"remote",
	"prompt-assist",
	"tmux-launch",
];
const sessionCommands = ["sandbox", "tasks", "memory", "rewind", "remote-control", "prompt-assist"];

describe.skipIf(!hasTmux)("run extensions", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	it.each([
		["on RPC", false],
		["in a pane", true],
	])("inherits user extension and MCP tools %s", { timeout: piStartsTimeout(3) }, async (_, runsInPanes) => {
		vi.stubEnv("BLUCLAWD_RPC_PROVIDER_EXTENSIONS", undefined);
		const real = await startRealPi({ runsInPanes, extensions: [...DEFAULT_EXTENSIONS, ...sessionExtensions] });
		pi = real;
		const configDir = join(real.cwd, ".pi");
		mkdirSync(configDir);
		writeFileSync(
			join(configDir, "mcp.json"),
			JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [MCP], exposure: "direct" } } }),
		);
		writeFileSync(join(real.cwd, "notes.txt"), "The run's read tool opened this file.\n");
		const callMcp = { tool: "mcp__echo__echo", args: {} };
		const callExtension = { tool: "extension_echo", args: {} };
		const narrowed = {
			name: "narrowed",
			description: "Inspect the tool loadout.",
			instructions: "Inspect your tools.",
			disallowedTools: extensionTools,
		};
		real.script("main", [
			callExtension,
			callMcp,
			{ tool: "subagent", args: { agent: "general-purpose", name: "child", task: "Inspect your tools." } },
			{ tool: "subagent", args: { agent: narrowed, name: "narrow", task: "Inspect your tools." } },
			{ text: "done" },
		]);
		real.script("child", [
			callExtension,
			callMcp,
			{ tool: "read", args: { path: "notes.txt" } },
			{ text: "Inspected." },
		]);
		real.script("narrow", [
			{
				tool: "codemode",
				args: { code: 'return (await searchTools("echo")).map((tool) => tool.name).join(",") || "no echo tools";' },
			},
			{ text: "Inspected." },
		]);
		real.start([
			"--approve",
			"-e",
			EXTENSION,
			"--tools",
			["subagent", "codemode", "read", ...extensionTools].join(","),
			"--",
			"delegate",
		]);

		const [root, afterRootExtension, afterMcp] = await real.waitForRequests("main", 5);
		const [child, afterExtension, afterChildMcp, afterRead] = real.requests("child");
		const [narrow, afterSearch] = real.requests("narrow");
		expect(toolNames(root)).toEqual(expect.arrayContaining(extensionTools));
		expect(toolNames(child)).toEqual(expect.arrayContaining(extensionTools));
		const rootCommands = conversation(afterRootExtension).at(-1)?.text.split("\n");
		const childCommands = conversation(afterExtension).at(-1)?.text.split("\n") ?? [];
		expect(rootCommands).toEqual(expect.arrayContaining(sessionCommands));
		expect(childCommands.filter((name) => sessionCommands.includes(name))).toEqual([]);
		expect(childCommands.includes("help")).toBe(runsInPanes);
		const rootMcp = conversation(afterMcp).at(-1)?.text;
		const childMcp = conversation(afterChildMcp).at(-1)?.text;
		expect(rootMcp).toMatch(/mcp:\d+/);
		expect(childMcp).toMatch(/mcp:\d+/);
		expect(childMcp).not.toBe(rootMcp);
		expect(conversation(afterRead).at(-1)?.text).toBe("The run's read tool opened this file.\n");
		expect(toolNames(narrow)).toEqual(["codemode", "read", "subagent", "subagent_message"]);
		expect(conversation(afterSearch).at(-1)?.text).toContain("no echo tools");
	});
});
