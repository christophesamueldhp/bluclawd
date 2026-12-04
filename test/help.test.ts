import { describe, expect, it } from "vitest";
import help from "../ext/help/index.ts";

async function helpText(extensionCommands: string[]): Promise<string> {
	const renderers = new Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	let entry: unknown;
	help({
		registerEntryRenderer: (type: string, render: never) => renderers.set(type, render),
		registerCommand: (name: string, options: { handler: never }) => commands.set(name, options.handler),
		appendEntry: (_type: string, data: unknown) => {
			entry = { data };
		},
		on: () => {},
		getCommands: () => extensionCommands.map((name) => ({ name, description: "", source: "extension" })),
	} as never);
	await commands.get("help")?.("", {});
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const component = renderers.get("bluclawd:help")?.(entry, {}, theme) as { render(width: number): string[] };
	return component.render(120).join("\n");
}

describe("/help", () => {
	it("offers ← ← only while agent view is there", async () => {
		expect(await helpText(["agent-view", "rewind"])).toContain("← ←");
		expect(await helpText(["rewind"])).not.toContain("← ←");
	});

	it("lists the exit words, trust shortcut, deny setting, and subagent tool under Input", async () => {
		const text = await helpText([]);
		const input = text.split(/\n *\n/).find((section) => section.trimStart().startsWith("Input"));
		expect(input).toMatch(/exit, \/exit, quit, :q, :q!, :wq, :wq! +quit pi or detach/);
		expect(input).toMatch(/Alt\+M +cycle defaultProjectTrust/);
		expect(input).toMatch(/permissions\.deny +block matching tool calls/);
		expect(input).toMatch(/subagent +the model's tool for launching runs/);
		expect(input).toContain("/hotkeys");
	});

	it("groups built-in and extension commands and keeps unlisted commands under Other", async () => {
		const text = await helpText([
			"sandbox",
			"prompt-assist",
			"web",
			"memory",
			"collaborate",
			"clean-workspace",
			"agent-view",
			"agent-view-private",
			"local-command",
		]);
		const sections = text
			.replace(/ +$/gm, "")
			.split("\n\n")
			.map((section) => section.trim());
		const expected = {
			"Code & review": ["/clean-workspace"],
			"Permissions & safety": ["/sandbox"],
			"Extensions & integrations": ["/prompt-assist", "/web", "/memory", "/collaborate"],
			"Info & diagnostics": ["/bug"],
		};
		for (const [heading, names] of Object.entries(expected)) {
			const section = sections.find((section) => section.startsWith(`${heading}\n`));
			const commands = section
				?.split("\n")
				.slice(1)
				.map((line) => line.trim().split(/\s+/, 1)[0]);
			expect(commands, heading).toEqual(expect.arrayContaining(names));
		}
		expect(sections.find((section) => section.startsWith("Other\n"))).toMatch(/^Other *\n +\/local-command$/);
		expect(text).not.toContain("/agent-view");
	});
});

describe("/context", () => {
	const tool = (description: string) => ({ name: "ab", description, parameters: { type: "object" } });

	async function recordedToolChars(requests: unknown[][]): Promise<unknown> {
		const handlers = new Map<string, (event: unknown) => void>();
		const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
		let data: { toolDefinitionChars?: number } | undefined;
		help({
			registerEntryRenderer: () => {},
			registerCommand: (name: string, options: { handler: never }) => commands.set(name, options.handler),
			on: (event: string, handler: (event: unknown) => void) => handlers.set(event, handler),
			appendEntry: (_type: string, entry: typeof data) => {
				data = entry;
			},
			getAllTools: () => [tool("cde"), { ...tool("not declared"), name: "inactive" }],
			getActiveTools: () => ["ab"],
		} as never);
		for (const messages of requests) handlers.get("context_with_system")?.({ type: "context_with_system", messages });
		await commands.get("context")?.("", {
			model: { provider: "p", id: "m" },
			getContextUsage: () => ({ contextWindow: 1000, tokens: 100, percent: 10 }),
			getSystemPrompt: () => "",
		});
		return data?.toolDefinitionChars;
	}

	it("counts the tools the last request declared, with the descriptions the model got", async () => {
		const system = { role: "system", content: "", timestamp: 0, toolsAdded: [tool("cde, rewritten by its loadout")] };
		expect(await recordedToolChars([[system, { role: "user", content: "hi", timestamp: 0 }]])).toBe(48);
	});

	it("counts the registered active tools before this process has sent a request", async () => {
		expect(await recordedToolChars([])).toBe(22);
	});
});
