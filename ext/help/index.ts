/**
 * `pi.getCommands()` does NOT include built-ins, so the vendored built-in table
 * is merged in here.
 */

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { BUILTIN_SLASH_COMMANDS } from "../_shared/builtin-commands.ts";
import { categorizeCommands } from "./categories.ts";
import { registerDiagnostics } from "./diagnostics.ts";

const isAgentViewPlumbing = (name: string) => name.startsWith("agent-view");

interface HelpEntry {
	name: string;
	description: string;
}

interface HelpData {
	version: string;
	appName: string;
	commands: HelpEntry[];
	templates: HelpEntry[];
	skills: HelpEntry[];
	agentView?: boolean;
}

function pad(name: string, width: number): string {
	return name.length >= width ? name : name.padEnd(width);
}

const help: InlineExtension = {
	name: "help",
	factory: (pi) => {
		registerDiagnostics(pi);

		pi.registerEntryRenderer<HelpData>("bluclawd:help", (entry, _options, theme) => {
			const data = entry.data;
			if (!data) return new Text("", 1, 0);

			const lines: string[] = [theme.bold(`${data.appName} v${data.version} — help`), ""];
			lines.push(theme.bold("Input"));
			lines.push(
				`  ${theme.fg("accent", "! <cmd>")}   ${theme.fg("dim", "run bash, output added to context (!! to keep it out)")}`,
			);
			lines.push(
				`  ${theme.fg("accent", "@ <path>")}  ${theme.fg("dim", "mention a file (Tab autocompletes paths)")}`,
			);
			if (data.agentView !== false) {
				lines.push(
					`  ${theme.fg("accent", "← ←")}       ${theme.fg("dim", "agent view: background sessions (on an empty prompt)")}`,
				);
			}
			lines.push(
				`  ${theme.fg("accent", "/hotkeys")}  ${theme.fg("dim", "every keyboard shortcut, extensions' too")}`,
			);
			lines.push(
				`  ${theme.fg("accent", "exit, /exit, quit, :q, :q!, :wq, :wq!")}  ${theme.fg("dim", "quit pi or detach (enter one alone, any case)")}`,
				`  ${theme.fg("accent", "Alt+M")}  ${theme.fg("dim", "cycle defaultProjectTrust for newly opened projects")}`,
				`  ${theme.fg("accent", "permissions.deny")}  ${theme.fg("dim", "block matching tool calls")}`,
				`  ${theme.fg("accent", "subagent")}  ${theme.fg("dim", "the model's tool for launching runs")}`,
			);

			const width =
				Math.max(
					1,
					...data.commands.map((c) => c.name.length),
					...data.templates.map((c) => c.name.length),
					...data.skills.map((c) => c.name.length),
				) + 2;
			const described = new Map(data.commands.map((c) => [c.name, c.description]));

			for (const group of categorizeCommands(data.commands.map((c) => c.name))) {
				lines.push("", theme.bold(group.title));
				for (const name of group.names) {
					lines.push(`  /${pad(name, width)} ${theme.fg("dim", described.get(name) ?? "")}`);
				}
			}

			for (const [title, entries] of [
				["Prompt templates", data.templates],
				["Skills", data.skills],
			] as const) {
				if (entries.length === 0) continue;
				lines.push("", theme.bold(title));
				for (const entry of entries) {
					lines.push(`  /${pad(entry.name, width)} ${theme.fg("dim", entry.description)}`);
				}
			}

			const container = new Container();
			container.addChild(new Spacer(1));
			container.addChild(new Text(lines.join("\n"), 1, 0));
			return container;
		});

		pi.registerCommand("help", {
			description: "Show help and available commands",
			handler: async () => {
				const registered = pi.getCommands();
				const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.name));

				const commands: HelpEntry[] = BUILTIN_SLASH_COMMANDS.map((c) => ({
					name: c.name,
					description: c.description,
				}));
				for (const command of registered) {
					if (command.source !== "extension" || builtinNames.has(command.name)) continue;
					if (isAgentViewPlumbing(command.name)) continue;
					commands.push({ name: command.name, description: command.description ?? "" });
				}

				const pick = (source: string): HelpEntry[] =>
					registered
						.filter((c) => c.source === source)
						.map((c) => ({ name: c.name, description: c.description ?? "" }));

				pi.appendEntry<HelpData>("bluclawd:help", {
					version: VERSION,
					appName: "pi",
					commands,
					templates: pick("prompt"),
					skills: pick("skill"),
					agentView: registered.some((c) => c.source === "extension" && c.name === "agent-view"),
				});
			},
		});
	},
};

export default help.factory;
