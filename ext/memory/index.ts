import { basename, dirname, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionFactory, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { sharedRef } from "../_shared/global-state.ts";
import { toolOffNoticeOnce, turnOnHint } from "../_shared/notice-once.ts";
import { readSettings, type StartupSettings, startupSettings } from "../_shared/startup-settings.ts";
import { timed } from "../_shared/timing.ts";
import { loadMemoryEnabled, saveMemoryEnabled } from "./prefs.ts";
import {
	capIndex,
	deleteMemory,
	invalidMemory,
	listMemories,
	MEMORY_TYPES,
	memoryDir,
	readIndex,
	readMemory,
	saveMemory,
} from "./store.ts";

const PARAMETERS = Type.Object(
	{
		action: Type.Union([Type.Literal("save"), Type.Literal("read"), Type.Literal("delete")]),
		name: Type.String({ description: "Kebab-case slug." }),
		description: Type.Optional(Type.String({ description: "One line for the Memory index." })),
		type: Type.Optional(Type.Union(MEMORY_TYPES.map((type) => Type.Literal(type)))),
		body: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

const reply = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text }],
	details: undefined,
	isError,
});

const TIDY_UP = "Merge related Memories or delete stale ones.";
const namesMemory = ({ settings }: StartupSettings) => settings.getDefaultTools()?.includes("memory") === true;
const toolOff = (named: boolean) =>
	`The memory tool is off, so this session neither loads nor saves Memories. ${
		named
			? 'Your "defaultTools" setting has it, but this session was started without it, so it applies from a new session. For this session, resume it with pi --tools +memory.'
			: turnOnHint("memory")
	}`;
const memoriesUnread = (named: boolean) =>
	named
		? 'This Project has Memories, but this session was started without the memory tool, so it neither loads nor saves them. Your "defaultTools" setting has it, so it applies from a new session. For this session, resume it with pi --tools +memory.'
		: `This Project has Memories, but the memory tool is off by default now, so this session neither loads nor saves them. ${turnOnHint("memory")}`;
const sessionsGivenToolAcrossReloads = sharedRef("memory.toolSessions", new Set<string>());
const lines = (count: number) => `${count} line${count === 1 ? "" : "s"}`;

async function projectAcrossWorktrees(pi: ExtensionAPI, cwd: string): Promise<string> {
	const result = await pi.exec("git", ["rev-parse", "--git-common-dir"], { cwd });
	if (result.code !== 0) return cwd;
	const commonDir = resolve(cwd, result.stdout.trim());
	return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

const GUIDANCE = `# Memory

Keep one fact per Memory across sessions for this Project. The Memory index is from session start. Use \`memory\` read for relevant details.

Types:
- user: role, expertise and preferences.
- feedback: the user's corrections and confirmed approaches.
- project: ongoing work, goals or constraints beyond the code and git history.
- reference: external resources (URLs, dashboards, tickets).
Add **Why:** and **How to apply:** lines after feedback and project facts.

Most sessions save nothing. Skip secrets, credentials, conversation-only details and anything already in the repository, AGENTS.md or CLAUDE.md. Check the index before saving and reuse an existing name to update the fact. Delete incorrect Memories. Use absolute dates.`;

function promptSection(index: string): string {
	const { kept, dropped } = capIndex(index);
	const note = dropped > 0 ? ["", `(Memory index truncated: ${lines(dropped)} more not shown. ${TIDY_UP})`] : [];
	return [GUIDANCE, "", "## Memory index", "", kept || "(No Memories yet.)", ...note].join("\n");
}

export function createMemoryExtension(options: { agentDir?: string } = {}): ExtensionFactory {
	return (pi) => {
		const agentDir = () => options.agentDir ?? getAgentDir();
		let dir: string | undefined;
		let sessionStartPromptSection: string | undefined;
		let toolGiven = false;

		pi.on("session_start", async (event, ctx) => {
			const enabled = loadMemoryEnabled(agentDir());
			const toolActive = pi.getActiveTools().includes("memory");
			const session = ctx.sessionManager.getSessionId();
			toolGiven = toolActive || (event.reason === "reload" && sessionsGivenToolAcrossReloads.get().has(session));
			if (toolGiven) sessionsGivenToolAcrossReloads.get().add(session);
			if (!enabled) pi.setActiveTools(pi.getActiveTools().filter((tool) => tool !== "memory"));
			dir = enabled ? memoryDir(agentDir(), await projectAcrossWorktrees(pi, ctx.cwd)) : undefined;
			const index = dir ? readIndex(dir) : "";
			sessionStartPromptSection = dir && toolActive ? promptSection(index) : undefined;
			if (!toolGiven && index.trim())
				toolOffNoticeOnce(
					ctx,
					agentDir(),
					"memory-tool-off",
					memoriesUnread(namesMemory(startupSettings(event, ctx))),
				);
		});

		pi.on("before_agent_start", (event) => {
			if (sessionStartPromptSection) event.systemPromptOptions.sections.memory = sessionStartPromptSection;
		});

		pi.registerTool({
			name: "memory",
			label: "Memory",
			exposure: "model-only",
			defaultActive: false,
			description:
				"Save, read or delete a Project Memory. Save requires description, type and body and replaces the same name.",
			parameters: PARAMETERS,
			execute: async (_toolCallId, params: Static<typeof PARAMETERS>) => {
				if (!dir)
					return reply("Memory is turned off for this session; the user can turn it on with /memory.", true);
				if (params.action === "read") {
					const memory = readMemory(dir, params.name);
					return memory === undefined ? reply(`No Memory "${params.name}".`, true) : reply(memory);
				}
				if (params.action === "delete") {
					const deleted = deleteMemory(dir, params.name);
					return reply(deleted ? `Deleted Memory "${params.name}".` : `No Memory "${params.name}".`, !deleted);
				}
				const { name, description, type, body } = params;
				if (description === undefined || type === undefined || body === undefined) {
					return reply("save needs description, type and body.", true);
				}
				const memory = { name, description, type, body };
				const invalid = invalidMemory(memory);
				if (invalid) return reply(invalid, true);
				saveMemory(dir, memory);
				const { dropped } = capIndex(readIndex(dir));
				return reply(
					dropped > 0
						? `Saved Memory "${name}", but the Memory index is now too long: its last ${lines(dropped)} will not be loaded in a later session. ${TIDY_UP}`
						: `Saved Memory "${name}".`,
				);
			},
		});

		pi.registerCommand("memory", {
			description: "List, view or delete this project's Memories, or turn memory on or off",
			handler: async (_args, ctx) => {
				const enabled = loadMemoryEnabled(agentDir());
				const project = dir ?? memoryDir(agentDir(), await projectAcrossWorktrees(pi, ctx.cwd));
				const memories = listMemories(project);
				const labels = memories.map((m) => `${m.name} (${m.type}) — ${m.description}`);
				const status = `Memory ${enabled ? "on" : "off"}`;
				const toolNote = toolGiven ? [] : [toolOff(namesMemory(readSettings(ctx)))];
				if (!ctx.hasUI) {
					ctx.ui.notify([`${status}: ${project}`, ...toolNote, ...labels].join("\n"), "info");
					return;
				}
				const toggle = enabled ? "Turn memory off" : "Turn memory on";
				const title = [
					`${status} · ${memories.length === 0 ? "no Memories yet" : `${memories.length} Memories`}`,
					project,
					...toolNote,
				].join("\n");
				const choice = await ctx.ui.select(title, [...labels, toggle]);
				if (!choice) return;
				if (choice === toggle) {
					saveMemoryEnabled(agentDir(), !enabled);
					ctx.ui.notify(
						enabled
							? "Memory turned off. It applies from the next session or /reload."
							: ["Memory turned on. It applies from the next session.", ...toolNote].join("\n"),
						"info",
					);
					return;
				}
				const memory = memories[labels.indexOf(choice)];
				const action = await ctx.ui.select(readMemory(project, memory.name) ?? memory.name, ["Delete", "Back"]);
				if (action !== "Delete") return;
				ctx.ui.notify(
					deleteMemory(project, memory.name) ? `Deleted Memory "${memory.name}".` : `No Memory "${memory.name}".`,
					"info",
				);
			},
		});
	};
}

export default timed("memory", createMemoryExtension());
