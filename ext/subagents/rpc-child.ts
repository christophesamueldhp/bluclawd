import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
	type BashOperations,
	createBashToolDefinition,
	createCodemodeExtension,
	type ExtensionAPI,
	type ExtensionUIContext,
	getAgentDir,
	type ToolCallEventResult,
	type ToolResultEvent,
	type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { readHostSpec } from "../../daemon/run-host-spec.ts";
import { withCommandPrefix } from "../_shared/command-prefix.ts";
import { resolveDenyRulePath } from "../_shared/deny-rule-path.ts";
import { diag } from "../_shared/diag.ts";
import { resolveToCwd } from "../_shared/path-resolve.ts";
import { startupSettings } from "../_shared/startup-settings.ts";
import { evaluateToolCallDeny, filterDeniedGrepToolResult } from "../permissions/policy.ts";
import { fileToolRule } from "../permissions/rules.ts";
import type { AskNetwork } from "../sandbox/runtime.ts";
import { generationSlot } from "./generation-slot.ts";
import { runDefinitionLocation } from "./generation-state.ts";
import { PARENT_MESSAGE_ADDRESS, SUBAGENT_MESSAGE_TOOL } from "./messages.ts";
import { askRunApproval, NETWORK_ACCESS } from "./run-approvals.ts";
import { RUN_MESSAGE_KINDS, type RunOutboxMessage } from "./run-mailbox.ts";
import { noteProcessCleanupUncertain } from "./run-process-reaper.ts";
import {
	defaultRunSandboxInputs,
	isRunSandboxInputs,
	liveRunSandbox,
	type RunSandboxInputs,
	runSandboxPolicy,
} from "./run-sandbox-inputs.ts";
import { createRunShell, RUN_SANDBOX_RUNTIME_TOOLS } from "./run-shell.ts";
import { within } from "./run-workspace.ts";
import { registerTokenBudget } from "./token-budget.ts";

const MAX_MESSAGE_BYTES = 8192;

export const RUN_DEFINITION_FLAG = "bluclawd-run-definition";

export interface RpcDenyRules {
	cwd: string;
	rules: string[];
	builtIn?: true;
}

const rootOrchestratorSchema = Type.Object({
	sessionId: Type.String(),
	cwd: Type.String(),
	projectTrusted: Type.Boolean(),
	pane: Type.Optional(Type.String()),
	headless: Type.Optional(Type.Literal(true)),
});

export interface RunPolicy {
	depth?: number;
	forked?: true;
	rootOrchestrator?: Static<typeof rootOrchestratorSchema>;
	tools: string[];
	deny: RpcDenyRules[];
	workspace?: { root: string; source: string; gitDir: string; includeFrom?: string };
	shell?: { runId: string; runDir: string };
	sandbox?: RunSandboxInputs;
}

const SHELL_EXCLUSIVE_FILE_TOOLS = ["read", "grep", "find", "ls", "edit", "write"];

export const WRITE_TOOLS = ["edit", "write"];

export function worktreeDenyRules({ deny, workspace }: RunPolicy): RpcDenyRules[] {
	if (!workspace) return deny;
	const rules = deny.flatMap(({ cwd, rules }) =>
		rules.flatMap((rule) => {
			const file = fileToolRule(rule);
			if (!file) return [];
			const path = resolveDenyRulePath(file.path, cwd, homedir());
			return within(workspace.source, path)
				? [`${file.verb}(/${join(workspace.root, relative(workspace.source, path))})`]
				: [];
		}),
	);
	return [...deny, { cwd: workspace.root, rules }];
}

const runPolicySchema = Type.Object({
	depth: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	source: Type.Optional(Type.String()),
	rootOrchestrator: Type.Optional(rootOrchestratorSchema),
	tools: Type.Array(Type.String()),
	deny: Type.Array(
		Type.Object({ cwd: Type.String(), rules: Type.Array(Type.String()), builtIn: Type.Optional(Type.Literal(true)) }),
	),
	workspace: Type.Optional(
		Type.Object({
			root: Type.String(),
			baseline: Type.Object({ source: Type.String(), gitDir: Type.String() }),
			includeFrom: Type.Optional(Type.String()),
		}),
	),
	shell: Type.Optional(Type.Object({ runId: Type.String(), runDir: Type.String() })),
	sandbox: Type.Optional(Type.Unknown()),
});

function readRunPolicy(path: unknown): RunPolicy | undefined {
	try {
		if (typeof path !== "string") return undefined;
		const data: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!Value.Check(runPolicySchema, data)) return undefined;
		const { depth, source, rootOrchestrator, tools, deny, workspace, shell, sandbox } = data;
		if (sandbox !== undefined && !isRunSandboxInputs(sandbox)) return undefined;
		return {
			tools,
			deny,
			depth,
			...(source === "fork" && { forked: true }),
			rootOrchestrator,
			...(workspace && {
				workspace: { root: workspace.root, ...workspace.baseline, includeFrom: workspace.includeFrom },
			}),
			...(shell && { shell }),
			...(sandbox && { sandbox }),
		};
	} catch {
		return undefined;
	}
}

function spellings(
	input: Record<string, unknown>,
	cwd: string,
	rulesCwd: string,
	workspace: RunPolicy["workspace"],
): [Record<string, unknown>, string][] {
	const path = resolveToCwd(typeof input.path === "string" && input.path ? input.path : ".", cwd);
	const found: [Record<string, unknown>, string][] = [
		[input, cwd],
		[{ ...input, path }, rulesCwd],
	];
	if (!workspace) return found;
	for (const candidate of new Set([path, realpathOrSelf(path)])) {
		if (!within(workspace.root, candidate)) continue;
		found.push([{ ...input, path: join(workspace.source, relative(workspace.root, candidate)) }, rulesCwd]);
	}
	return found;
}

function realpathOrSelf(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

function denyRunToolCall(
	policy: RunPolicy,
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
	shellEnv: NodeJS.ProcessEnv | undefined,
): ToolCallEventResult | undefined {
	const deny = tool === "bash" && policy.sandbox?.state?.kind === "off" ? worktreeDenyRules(policy) : policy.deny;
	for (const { cwd: rulesCwd, rules } of deny) {
		for (const [spelling, at] of spellings(input, cwd, rulesCwd, policy.workspace)) {
			const denied = evaluateToolCallDeny(rules, tool, spelling, at, shellEnv);
			if (denied) return denied;
		}
	}
	return undefined;
}

function landingOf(target: string): string | undefined {
	let existing = target;
	for (;;) {
		try {
			lstatSync(existing);
			break;
		} catch {
			existing = dirname(existing);
		}
	}
	try {
		return join(realpathSync(existing), relative(existing, target));
	} catch {
		return undefined;
	}
}

function unwritable(root: string | undefined, path: unknown, cwd: string, readOnly: boolean): string | undefined {
	if (!root) return "Refused: this run has no worktree of its own to change files in.";
	if (typeof path !== "string" || !path) return "Refused: no path to change.";
	const area = readOnly ? "session temp" : "worktree";
	const outside = `Refused: ${path} is outside this run's ${area}, ${root}; it may change files only there.`;
	const target = resolveToCwd(path, cwd);
	const landing = landingOf(target);
	if (landing === undefined) return outside;
	for (const spelled of [target, landing]) {
		if (!within(root, spelled)) return outside;
		const segments = relative(root, spelled).split(sep);
		if (segments.some((segment) => segment.toLowerCase() === ".git")) {
			return `Refused: ${path} is Git's own state, which this run may not change.`;
		}
	}
	return undefined;
}

export function registerRunTools(pi: ExtensionAPI) {
	diag(getAgentDir(), "child.load");
	const slot = generationSlot();
	if (slot) {
		pi.on("before_agent_start", async (_event, ctx) => {
			try {
				await slot.withSlot(() => {});
			} catch (error) {
				ctx.abort();
				throw error;
			}
		});
	}
	// pi's own codemode, which `-ne` leaves out, without `models`, because its helpers call models outside every tool hook.
	createCodemodeExtension({ models: false })(pi);
	pi.registerFlag(RUN_DEFINITION_FLAG, { description: "The run's admitted definition", type: "string" });
	registerTokenBudget(pi, () => {
		const location = runDefinitionLocation(pi.getFlag(RUN_DEFINITION_FLAG));
		if (!location) return;
		const { runDir, generation } = location;
		const spec = readHostSpec(runDir);
		if (!spec.pane && spec.generation === generation) return { runDir, generation, tokenBudget: spec.tokenBudget };
	});

	let policy: RunPolicy | undefined;
	const currentPolicy = () => {
		policy ??= readRunPolicy(pi.getFlag(RUN_DEFINITION_FLAG));
		return policy;
	};

	let commandRunning: Promise<void> | undefined;
	const fileToolsRunning = new Set<string>();
	const waitForFileTools = async () => {
		while (fileToolsRunning.size > 0) await new Promise((resolve) => setTimeout(resolve, 10));
	};
	pi.on("tool_execution_end", (event) => {
		fileToolsRunning.delete(event.toolCallId);
	});
	let commandPrefix: string | undefined;
	pi.on("session_start", (event, ctx) => {
		try {
			commandPrefix = startupSettings(event, ctx).settings.getShellCommandPrefix();
		} catch {
			commandPrefix = undefined;
		}
	});
	const shell = runShell(
		() => commandPrefix,
		async (run) => {
			while (commandRunning) await commandRunning;
			let done = () => {};
			commandRunning = new Promise((resolve) => {
				done = resolve;
			});
			try {
				await waitForFileTools();
				return await run();
			} finally {
				commandRunning = undefined;
				done();
			}
		},
	);
	pi.on("session_start", (_event, ctx) => {
		const location = runDefinitionLocation(pi.getFlag(RUN_DEFINITION_FLAG));
		const admitted = currentPolicy();
		if (!location || !admitted) return;
		const { runDir, generation } = location;
		const agentDir = getAgentDir();
		const sandbox = shell.configure(
			{ runId: basename(runDir), runDir, cwd: ctx.cwd, workspace: admitted.workspace, deny: admitted.deny },
			{
				agentDir,
				sandbox: admitted.sandbox,
				processCleanupUncertain: () => noteProcessCleanupUncertain(runDir, generation),
			},
		);
		const inputs = admitted.sandbox ?? defaultRunSandboxInputs;
		const state = inputs.state;
		if (sandbox.kind === "off") {
			liveRunSandbox.set({ inputs: { ...inputs, releaseCwd: sandbox.cwd } });
		} else {
			const policy = sandbox.delegationPolicy;
			liveRunSandbox.set({
				inputs: {
					...inputs,
					releaseCwd: policy.cwd,
					state: state?.kind === "unavailable" ? state : { kind: "on", ...policy },
				},
				checkRead: sandbox.checkRead,
			});
			if (admitted.tools.some((tool) => RUN_SANDBOX_RUNTIME_TOOLS.has(tool))) {
				void sandbox.prepare().catch(() => {});
			}
		}
		const tools = new Set(admitted.tools);
		const { read, ls, find, grep, write, edit } = sandbox.fileTools;
		if (tools.has(read.name)) pi.registerTool(read);
		if (tools.has(ls.name)) pi.registerTool(ls);
		if (tools.has(find.name)) pi.registerTool(find);
		if (tools.has(grep.name)) pi.registerTool(grep);
		if (tools.has(write.name)) pi.registerTool(write);
		if (tools.has(edit.name)) pi.registerTool(edit);
		diag(agentDir, "child.configured", { run: basename(runDir), tools: admitted.tools });
	});

	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		const admitted = currentPolicy();
		if (!admitted) return { block: true, reason: "Refused: this run's admitted policy could not be read." };
		const alwaysGranted = event.toolName === SUBAGENT_MESSAGE_TOOL;
		if (alwaysGranted) return undefined;
		const lost = shell.uncontained();
		if (lost) return { block: true, reason: lost };
		if (!admitted.tools.includes(event.toolName)) {
			return { block: true, reason: `Refused: this run was not given ${event.toolName}.` };
		}
		const state = admitted.sandbox?.state;
		if (
			state?.kind === "unavailable" &&
			(RUN_SANDBOX_RUNTIME_TOOLS.has(event.toolName) ||
				(state.policyInvalid && SHELL_EXCLUSIVE_FILE_TOOLS.includes(event.toolName)))
		) {
			return { block: true, reason: `Refused: its orchestrator's sandbox cannot run: ${state.reason}.` };
		}
		const problem = await shell.policyError();
		if (problem) return { block: true, reason: `Refused: this run's sandbox policy could not be read (${problem}).` };
		if (event.toolName === "bash" && !admitted.shell) {
			return { block: true, reason: "Refused: this run has no shell of its own." };
		}
		if (WRITE_TOOLS.includes(event.toolName)) {
			const readOnly = runSandboxPolicy(state)?.settings.profile?.kind === "read-only";
			const refused = unwritable(
				readOnly ? shell.tmp() : admitted.workspace?.root,
				(event.input as { path?: unknown }).path,
				ctx.cwd,
				readOnly,
			);
			if (refused) return { block: true, reason: refused };
		}
		const shellEnv = event.toolName === "bash" ? shell.commandEnv() : undefined;
		const denied = denyRunToolCall(admitted, event.toolName, event.input, ctx.cwd, shellEnv);
		if (denied) return denied;
		if (admitted.shell && SHELL_EXCLUSIVE_FILE_TOOLS.includes(event.toolName)) {
			while (commandRunning) await commandRunning;
			const lost = shell.uncontained();
			if (lost) return { block: true, reason: lost };
			fileToolsRunning.add(event.toolCallId);
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => dropDeniedGrepLines(currentPolicy(), event, ctx.cwd));

	pi.registerTool({
		name: SUBAGENT_MESSAGE_TOOL,
		label: "Message",
		exposure: "model-only",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		description:
			'Tell your orchestrator something while you work, without waiting for your report. Kind "question" or "blocker" when you need its decision, "finding" for a result it should know now: each wakes it. Kind "progress" only updates the status line it can look at, and wakes nobody. To tell a sibling run of the same orchestrator, give its name as `to`. Sending is not a reply: keep working, and do not acknowledge messages you receive.',
		parameters: Type.Object(
			{
				kind: Type.Union(
					RUN_MESSAGE_KINDS.map((kind) => Type.Literal(kind)),
					{ description: "progress, finding, question or blocker." },
				),
				content: Type.String({ description: "The message, self-contained." }),
				to: Type.Optional(
					Type.String({
						description: `A sibling run's name, or "${PARENT_MESSAGE_ADDRESS}" (the default) for your orchestrator.`,
					}),
				),
			},
			{ additionalProperties: false },
		),
		execute: async (_toolCallId, params) => {
			const to = params.to?.trim() || PARENT_MESSAGE_ADDRESS;
			if (Buffer.byteLength(params.content) > MAX_MESSAGE_BYTES) {
				throw new Error(`A message holds at most ${MAX_MESSAGE_BYTES} bytes; put the rest in your report.`);
			}
			const details: Omit<RunOutboxMessage, "seq"> = { to, kind: params.kind, content: params.content };
			const recipient = to === PARENT_MESSAGE_ADDRESS ? "your orchestrator" : `"${to}"`;
			return {
				content: [
					{
						type: "text",
						text: `Sent to ${recipient} as ${params.kind} (not yet handled). Keep working; do not wait for a reply.`,
					},
				],
				details,
			};
		},
	});

	pi.registerTool(shell.tool);

	pi.on("user_bash", () => ({
		result: { output: "Refused: a subagent run has no shell.", exitCode: 1, cancelled: false, truncated: false },
	}));
	return {
		runPolicy: currentPolicy,
		runIntegration: {
			policy: currentPolicy,
			exec: shell.exec,
			commandRefusal: (command: string, cwd: string) => {
				const admitted = currentPolicy();
				if (!admitted) return "this run's admitted policy could not be read";
				const denied = denyRunToolCall(admitted, "bash", { command }, cwd, shell.commandEnv());
				return denied && (denied.reason ?? "a deny rule forbids it");
			},
			writeRefusal: shell.integrationWriteRefusal,
			readRefusal: shell.integrationReadRefusal,
		},
	};
}

export default function rpcChild(pi: ExtensionAPI): void {
	registerRunTools(pi);
}

function dropDeniedGrepLines(
	admitted: RunPolicy | undefined,
	event: ToolResultEvent,
	cwd: string,
): ToolResultEventResult | undefined {
	let content = event.content as Array<{ type: string; text?: string; [k: string]: unknown }>;
	let filtered: ToolResultEventResult | undefined;
	for (const { cwd: rulesCwd, rules } of admitted?.deny ?? []) {
		for (const [input, at] of spellings(event.input as Record<string, unknown>, cwd, rulesCwd, admitted?.workspace)) {
			const result = filterDeniedGrepToolResult(
				rules,
				{
					toolName: event.toolName,
					input,
					content,
					structuredContent: event.structuredContent,
					isError: event.isError,
				},
				at,
			);
			if (result?.content) {
				content = result.content as typeof content;
				filtered = result;
			}
		}
	}
	return filtered;
}

function runShell(commandPrefix: () => string | undefined, exclusive: <T>(run: () => Promise<T>) => Promise<T>) {
	let ui: Pick<ExtensionUIContext, "select"> | undefined;
	const answers = new Map<string, Promise<boolean>>();
	let lastDialogSettled: Promise<unknown> = Promise.resolve();
	const ask: AskNetwork = ({ host, port }) => {
		const target = port === undefined ? host : `${host}:${port}`;
		let answer = answers.get(target);
		if (!answer) {
			answer = lastDialogSettled.then(
				async () => ui !== undefined && !(await askRunApproval(ui, { action: NETWORK_ACCESS, target }, undefined)),
			);
			lastDialogSettled = answer.catch(() => {});
			answers.set(target, answer);
		}
		return answer;
	};
	let shell: ReturnType<typeof createRunShell> | undefined;
	const exec: BashOperations["exec"] = (command, cwd, options) => {
		const current = shell;
		if (!current) throw new Error("Refused: this run has no shell of its own.");
		const prefixBelowDenyCheck = commandPrefix();
		return exclusive(() => current.exec(withCommandPrefix(prefixBelowDenyCheck, command), cwd, options));
	};
	const base = createBashToolDefinition(process.cwd(), { operations: { exec } });
	return {
		exec: (command: string, cwd: string, options: Parameters<BashOperations["exec"]>[2], ctx: ExtensionUIContext) => {
			ui = ctx;
			return exec(command, cwd, options);
		},
		configure: (
			scope: Parameters<typeof createRunShell>[0],
			options: Omit<Parameters<typeof createRunShell>[1], "ask">,
		) => {
			shell = createRunShell(scope, { ...options, ask });
			return shell;
		},
		policyError: () => (shell ? shell.policyError() : Promise.resolve("the run sandbox is not ready")),
		commandEnv: () => shell?.commandEnv(),
		integrationWriteRefusal: (path?: string) => {
			if (!shell) return "the run sandbox is not ready";
			return shell.kind === "contained" ? shell.integrationWriteRefusal(path) : undefined;
		},
		integrationReadRefusal: (path: string) => {
			if (!shell) return "the run sandbox is not ready";
			return shell.kind === "contained" ? shell.checkRead(path) : undefined;
		},
		tmp: () => (shell?.kind === "contained" ? shell.tmp : undefined),
		tool: {
			...base,
			executionMode: "sequential" as const,
			execute: ((toolCallId, params, signal, onUpdate, ctx) => {
				ui = ctx.ui;
				return base.execute(toolCallId, params, signal, onUpdate, ctx);
			}) as typeof base.execute,
		},
		uncontained: () => shell?.uncontained(),
	};
}
