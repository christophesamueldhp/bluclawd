import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { SessionMessage, SessionUsage } from "../../daemon/ipc/protocol.ts";
import { OrchestratorClient } from "../../daemon/orchestrator-client.ts";
import { checkPiInstall, type PiInstall, piGone } from "../../daemon/pi-install.ts";
import { runMachMarker } from "../../daemon/run-members.ts";
import { type RunHostLaunch, runPaneSession, runQueueKey, type SlotClaim } from "../../daemon/run-queue.ts";
import { diag } from "../_shared/diag.ts";
import * as forkSettings from "../_shared/settings.ts";
import { ownAndDefaultServerDirs } from "../sandbox/config.ts";
import {
	endRunProcesses,
	prepareRunContainment,
	type RunContainment,
	type RunContainmentReady,
} from "../sandbox/run-containment.ts";
import type { AgentDefinition } from "./definitions.ts";
import { TASK_TYPED_IN_PANE } from "./generation-protocol.ts";
import {
	type GenerationState,
	generationState,
	movePane,
	runDefinitionPath,
	runOwnerAlive,
	storeLaunch,
} from "./generation-state.ts";
import {
	haltedIntegration,
	NOTHING_TO_CLOSE,
	type RunReports,
	rpcRunMessageText,
	runTaskText,
	SUBAGENT_MESSAGE_TOOL,
} from "./messages.ts";
import {
	currentRunOwner,
	DELEGATE_TOOL,
	NESTED_RUN_CONTROLS,
	RPC_PROVIDER_EXTENSIONS_ENV,
	RUN_SLOT_ENV,
} from "./nested-runtime.ts";
import { truncateUtf8Safe } from "./results.ts";
import { type RpcDenyRules, RUN_DEFINITION_FLAG, type RunPolicy, WRITE_TOOLS } from "./rpc-child.ts";
import { prepareRpcHost, type RpcHostSpec } from "./rpc-host.ts";
import {
	answerRunApproval,
	markRunApprovalSeen,
	openRunApprovalRequests,
	type RunApprovalRequest,
	type RunQuestionAnswer,
	runApprovalWithdrawn,
	withdrawRunTextQuestions,
} from "./run-approvals.ts";
import { checksLines, generationEvidence, sessionFileEntries } from "./run-evidence.ts";
import {
	markRunOutboxRelayed,
	openRunInbox,
	type RunOutboxMessage,
	readRunOutbox,
	relayedRunOutbox,
	sealedRunInbox,
	sealRunInbox,
} from "./run-mailbox.ts";
import { PROCESS_CLEANUP_UNCERTAIN, processCleanupUncertain } from "./run-process-reaper.ts";
import { endHostGroup, stopRpcHost, until } from "./run-processes.ts";
import { needsRunContainment, type RunSandboxInputs, type RunSandboxState } from "./run-sandbox-inputs.ts";
import { RUN_SANDBOX_RUNTIME_TOOLS, runShellTmp } from "./run-shell.ts";
import { nestedSessionId, stopNestedRuns, stoppedNestedRunLabels } from "./run-tree.ts";
import {
	discardWorktree,
	type IsolatedWorkspace,
	materializeWorktree,
	releaseUnchangedWorktree,
	workspaceInstructions,
	worktreeOwner,
} from "./run-worktree.ts";
import {
	handedOff,
	isLegacyRun,
	type PiSettlement,
	type RunKind,
	type SubagentRunExecuteParams,
	type SubagentRunOutcome,
	type SubagentRunRecord,
	settledWithoutError,
} from "./runs.ts";
import { readChainResult, readRunReports, readRunUsageLedger, storedRunReportTextPath } from "./storage.ts";
import { sessionUsage } from "./usage.ts";

const CHILD_EXTENSION = fileURLToPath(new URL("./rpc-child.ts", import.meta.url));
const PANE_CHILD_EXTENSION = fileURLToPath(new URL("./pane-child.ts", import.meta.url));
const NESTED_ORCHESTRATOR = fileURLToPath(new URL("./nested-orchestrator.ts", import.meta.url));

export { DELEGATE_TOOL };
export const INTEGRATE_TOOL = "subagent_integrate";
export const ORCHESTRATOR_RUN_TOOLS = new Set([DELEGATE_TOOL, INTEGRATE_TOOL]);
export const WORKTREE_TOOLS = [...WRITE_TOOLS, "bash", INTEGRATE_TOOL];
const SESSION_TOOLS = new Set(["schedule_wakeup", "monitor", "memory"]);
const OPTIONAL_TOOL = "?";

const MCP_RESOURCES = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

export interface RpcLaunch {
	name: string;
	definition: RunDefinition;
	provider: string;
	modelId: string;
	thinkingLevel: string;
	tools: string[];
	extensions?: readonly string[];
	task: string;
	fork?: {
		context: string;
		images?: ImageContent[];
		systemPrompt: string;
		full?: { source: string; version: string };
	};
	cwd: string;
	runDir: string;
	agentDir: string;
	projectTrusted: boolean;
	sessionFile?: string;
	parentPane?: string;
	typed?: true;
	taskFrom?: "user";
	workspace?: IsolatedWorkspace;
	worktreeMade?: boolean;
	keepWorktree?: boolean;
	recovered?: RpcHostSpec;
	currentPane?: string;
	recheck(): string | undefined;
}

export interface RunDefinition extends AgentDefinition {
	depth?: number;
	forkedThrough?: string;
	runTokenBudget?: number;
	rootOrchestrator?: RunPolicy["rootOrchestrator"];
	tools: string[];
	deny: RpcDenyRules[];
	cwd: string;
	projectTrusted: boolean;
	admitted: { provider: string; modelId: string; thinkingLevel: string };
	pi?: PiInstall;
	workspace?: IsolatedWorkspace;
	shell?: { runId: string; runDir: string };
	sandbox?: RunSandboxInputs;
	admittedAt?: number;
}

export function runKind(run: Pick<SubagentRunRecord, "backend" | "kind" | "generation">, runDir: string): RunKind {
	if (isLegacyRun(run)) return "legacy";
	if (run.kind) return run.kind;
	const latest = generationState(runDir, run.generation);
	return latest.at !== "unadmitted" && latest.launch?.pane ? "pane" : "rpc";
}

export function narrowRunDefinition(
	definition: RunDefinition,
	grantable: readonly string[],
	deny: readonly RpcDenyRules[],
): RunDefinition {
	const stored = new Set(definition.deny.map((rules) => JSON.stringify(rules)));
	const tools = definition.tools.filter((tool) => grantable.includes(tool));
	return {
		...definition,
		tools: tools.includes(DELEGATE_TOOL) ? tools : tools.filter((tool) => !NESTED_RUN_CONTROLS.includes(tool)),
		deny: [...definition.deny, ...deny.filter((rules) => !stored.has(JSON.stringify(rules)))],
	};
}

export function rpcGrantableTools(callable: readonly string[], registered: readonly string[]): string[] {
	return [...callable, ...(registered.includes("codemode") && !callable.includes("codemode") ? ["codemode"] : [])];
}

const toolName = (listed: string) => (listed.endsWith(OPTIONAL_TOOL) ? listed.slice(0, -1) : listed);

type RoleTools = Pick<AgentDefinition, "name" | "tools" | "disallowedTools">;

export function rpcRunMayShell(definition: RoleTools, available: readonly string[]): boolean {
	return (
		available.includes("bash") &&
		!definition.disallowedTools?.includes("bash") &&
		(definition.tools === undefined || definition.tools.some((tool) => toolName(tool) === "bash"))
	);
}

export function rpcRunTools(
	definition: RoleTools,
	available: readonly string[],
	shell: RunContainmentReady | undefined,
	canDelegate = true,
): { ok: true; tools: string[] } | { ok: false; error: string } {
	const listed = (definition.tools ?? available.map((tool) => `${tool}${OPTIONAL_TOOL}`)).filter((entry) => {
		const tool = toolName(entry);
		return (
			!SESSION_TOOLS.has(tool) &&
			!NESTED_RUN_CONTROLS.includes(tool) &&
			!definition.disallowedTools?.includes(tool) &&
			(canDelegate || !ORCHESTRATOR_RUN_TOOLS.has(tool))
		);
	});
	const givable = (tool: string) => available.includes(tool) && (tool !== "bash" || shell?.ok === true);
	const unknown = listed.filter((tool) => !tool.endsWith(OPTIONAL_TOOL) && !available.includes(tool));
	if (unknown.length > 0) {
		return {
			ok: false,
			error: `Subagent role "${definition.name}" names tools the orchestrator cannot give a child: ${unknown.join(", ")}. Available: ${available.join(", ") || "none"}.`,
		};
	}
	const named = listed.filter((tool) => !tool.endsWith(OPTIONAL_TOOL) || givable(toolName(tool))).map(toolName);
	if (named.includes("bash") && !shell?.ok) {
		return {
			ok: false,
			error: `Subagent role "${definition.name}" names bash, and a run gets no shell here: ${shell?.ok === false ? shell.reason : "it was not checked"}. Give it a role that does not run commands.`,
		};
	}
	const controls = named.includes(DELEGATE_TOOL)
		? NESTED_RUN_CONTROLS.filter((tool) => available.includes(tool) && !definition.disallowedTools?.includes(tool))
		: [];
	return { ok: true, tools: [...new Set([...named, ...controls])] };
}

const ADDITIONAL_HOME_CREDENTIALS = [
	"Read(~/.gnupg/**)",
	"Read(~/.config/gcloud/**)",
	"Read(~/.azure/**)",
	"Read(~/.kube/**)",
	"Read(~/.docker/config.json)",
	"Read(~/.netrc)",
	"Read(~/Library/Keychains/**)",
];

/** A Read rule on an absolute path, which a rule spells with a leading `//`. */
const absoluteRead = (path: string) => `Read(/${path})`;

export function rpcDenyRules(
	agentDir: string,
	dirs: { cwd: string; trusted: boolean }[],
	state?: RunSandboxState,
): { ok: true; deny: RpcDenyRules[] } | { ok: false; error: string } {
	const deny: RpcDenyRules[] = [];
	for (const { cwd, trusted } of dirs) {
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
		const unread = [
			...settings.drainErrors().map(({ path, scope }) => path ?? `${scope} settings`),
			...forkSettings.invalidDenyScopes(settings).map((scope) => `${scope} permissions.deny`),
		];
		if (unread.length > 0) {
			return {
				ok: false,
				error: `Cannot launch subagent: the deny rules it must be held to cannot be read (${unread.join(", ")}).`,
			};
		}
		deny.push({ cwd, rules: forkSettings.denyRules(settings) });
	}
	if (state?.kind !== "off") {
		deny.push({
			cwd: homedir(),
			builtIn: true,
			rules: [
				...ADDITIONAL_HOME_CREDENTIALS,
				...["auth.json", "models.json"].map((name) => absoluteRead(join(agentDir, name))),
				...ownAndDefaultServerDirs().map((dir) => absoluteRead(join(dir, "**"))),
			],
		});
	}
	return { ok: true, deny };
}

export function runDenyForSandbox(deny: RpcDenyRules[], state: RunSandboxState | undefined): RpcDenyRules[] {
	if (state?.kind !== "off") return deny;
	return deny.filter(({ rules, builtIn }, index) => {
		const legacyBuiltIn =
			index >= 2 &&
			ADDITIONAL_HOME_CREDENTIALS.every((rule, i) => rules[i] === rule) &&
			rules[ADDITIONAL_HOME_CREDENTIALS.length]?.endsWith("/auth.json)") &&
			rules[ADDITIONAL_HOME_CREDENTIALS.length + 1]?.endsWith("/models.json)");
		return !builtIn && !legacyBuiltIn;
	});
}

function paneExtensions(agentDir: string, cwd: string): string[] {
	const own = ["branding", "transcript", "agent-view", "help", "vibes", "paste", "skills", "accounts"].map((name) =>
		fileURLToPath(new URL(`../${name}/index.ts`, import.meta.url)),
	);
	// By where it is installed, because `-e` would install a package source again, in a temporary place, for every run.
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const statusline = new DefaultPackageManager({ cwd, agentDir, settingsManager })
		.listConfiguredPackages()
		.flatMap(({ source, scope, installedPath }) =>
			scope === "user" && installedPath && /pistatusline/.test(source) ? [installedPath] : [],
		);
	return [...own, ...statusline];
}

function rpcArgs(launch: RpcLaunch, instructionsFile: string, definitionFile: string): string[] {
	const providers = (process.env[RPC_PROVIDER_EXTENSIONS_ENV] ?? "").split(":").filter(Boolean);
	const child = launch.tools.some((tool) => ORCHESTRATOR_RUN_TOOLS.has(tool)) ? NESTED_ORCHESTRATOR : CHILD_EXTENSION;
	const extensions = new Set([
		child,
		...(launch.parentPane ? [PANE_CHILD_EXTENSION] : []),
		...(launch.extensions ?? []),
		...providers,
		...(launch.parentPane ? paneExtensions(launch.agentDir, launch.cwd) : []),
	]);
	// Pi makes --tools an MCP allowlist only if it sees a name beginning with mcp__.
	const excludedTools = launch.tools.some((tool) => tool.startsWith("mcp__"))
		? []
		: ["mcp__*", ...MCP_RESOURCES.filter((tool) => !launch.tools.includes(tool))];
	if (launch.definition.disallowedTools?.includes(SUBAGENT_MESSAGE_TOOL)) excludedTools.push(SUBAGENT_MESSAGE_TOOL);
	return [
		...(launch.parentPane ? [] : ["--mode", "rpc"]),
		"-ne",
		...[...extensions].flatMap((path) => ["-e", path]),
		"--provider",
		launch.provider,
		"--model",
		launch.modelId,
		"--thinking",
		launch.thinkingLevel,
		"--tools",
		[...new Set([...launch.tools, SUBAGENT_MESSAGE_TOOL])].join(","),
		...(excludedTools.length ? ["--exclude-tools", excludedTools.join(",")] : []),
		"--name",
		launch.name,
		"--append-system-prompt",
		instructionsFile,
		// By its absolute path, because pi would ask on its stdout before opening a session by an id from another project.
		...(launch.sessionFile ? ["--session", launch.sessionFile] : ["--session-dir", launch.runDir]),
		launch.projectTrusted ? "--approve" : "--no-approve",
		`--${RUN_DEFINITION_FLAG}`,
		definitionFile,
	];
}

export const MAX_RUN_REPORT_BYTES = 8 * 1024;
export const REPORT_INSTRUCTIONS = [
	"",
	"",
	"## Your Report",
	"Your last message, once your work is done, is your Report to your orchestrator. Keep it concise, well under 2,000 tokens and shorter for simple work: what you found or changed, the checks you actually ran and how they ended, and what blocks you. Cite where the evidence is rather than pasting it; your transcript is kept. Never claim a check you did not run.",
].join("\n");

export function runInstructions(
	definition: Pick<RunDefinition, "instructions" | "sandbox"> & Partial<Pick<RunDefinition, "source">>,
	tools: readonly string[],
	workspace: IsolatedWorkspace | undefined,
): string {
	return (
		definition.instructions +
		(workspace
			? `\n${workspaceInstructions(
					workspace,
					tools.some((tool) => WORKTREE_TOOLS.includes(tool)),
					tools.includes("bash"),
					definition.sandbox?.state?.kind !== "off",
					definition.source !== "fork",
				)}`
			: "") +
		REPORT_INSTRUCTIONS
	);
}

const MAX_REASON_BYTES = 1024;

export interface RunSlots {
	ensure(): Promise<boolean>;
	claim(run: string, parent: string, signal: AbortSignal): Promise<"granted" | "waitExpired">;
	claimNow(run: string, parent: string): Promise<SlotClaim>;
	launch(run: string, host: RunHostLaunch): Promise<number>;
	release(run: string): Promise<void>;
}

export function daemonRunSlots(): RunSlots {
	const parentRun = process.env[RUN_SLOT_ENV];
	let sharedEnsure: Promise<boolean> | undefined;
	return {
		ensure: () => {
			sharedEnsure ??= new OrchestratorClient().ensureDaemon().finally(() => {
				sharedEnsure = undefined;
			});
			return sharedEnsure;
		},
		claim: async (run, parent, signal) =>
			(await new OrchestratorClient().claimRun(run, parent, signal, parentRun)) ? "granted" : "waitExpired",
		claimNow: (run, parent) => new OrchestratorClient().claimRunNow(run, parent, parentRun),
		launch: (run, host) => new OrchestratorClient().launchRun(run, host),
		release: (run) => new OrchestratorClient().releaseRun(run),
	};
}

const QUEUE_TRIES = 3;

async function startInTurn(
	run: string,
	parent: string,
	host: RunHostLaunch,
	recheck: () => string | undefined,
	slots: RunSlots,
	signal: AbortSignal,
): Promise<{ hostPid: number } | { refused: string } | { error: string } | undefined> {
	let failures = 0;
	while (!signal.aborted) {
		try {
			if ((await slots.claim(run, parent, signal)) === "waitExpired") {
				failures = 0;
				continue;
			}
			if (signal.aborted) break;
			const refused = recheck();
			if (refused) {
				await slots.release(run).catch(() => {});
				return { refused };
			}
			return { hostPid: await slots.launch(run, host) };
		} catch (error) {
			if (signal.aborted) break;
			await slots.ensure();
			if (++failures >= QUEUE_TRIES) {
				await slots.release(run).catch(() => {});
				return { error: error instanceof Error ? error.message : String(error) };
			}
		}
	}
	slots.release(run).catch(() => {});
	return undefined;
}

type HeldForGood = () => boolean;

export interface RpcRunDeps {
	reports: RunReports;
	slots: RunSlots;
	notStarted(reason: string): void;
	lost(reason: string): void;
	notify(report: Extract<SessionMessage, { kind: "report" }>): void;
	usage(sessionId: string, totals: SessionUsage): void;
	handOff: AbortSignal;
	relay(message: RunOutboxMessage): HeldForGood;
	typed(text: string): void;
	approve(request: RunApprovalRequest, signal: AbortSignal): Promise<RunQuestionAnswer>;
}

const untakenText = (count: number, runDir: string, generation: number) =>
	`${count} message${count === 1 ? "" : "s"} sent to it never reached its pi, kept in ${sealedRunInbox(runDir, generation)}`;

function prepareGeneration(record: Readonly<SubagentRunRecord>, launch: RpcLaunch): RpcHostSpec {
	const { recovered } = launch;
	if (recovered) return recovered;
	const instructions = join(launch.runDir, "instructions.md");
	const owner = currentRunOwner();
	const orchestrates = launch.tools.some((tool) => ORCHESTRATOR_RUN_TOOLS.has(tool));
	const sessionId =
		launch.tools.includes("subagent_resume") &&
		record.generation > 0 &&
		nestedSessionId(launch.runDir, record.generation - 1);
	const stopped = sessionId ? stoppedNestedRunLabels(launch.agentDir, sessionId) : [];
	const resumable = stopped.length
		? `\n\nStopped nested runs you can resume with subagent_resume: ${stopped.join(", ")}.`
		: "";
	writeFileSync(instructions, runInstructions(launch.definition, launch.tools, launch.workspace) + resumable);
	openRunInbox(launch.runDir, record.generation);
	const task = runTaskText(launch.task, launch.sessionFile !== undefined);
	const fork = launch.fork;
	const spec: RpcHostSpec = {
		args: rpcArgs(launch, instructions, runDefinitionPath(launch.runDir, record.generation)),
		...(orchestrates ? { orchestrates: true } : {}),
		...(owner ? { owner } : {}),
		cwd: launch.cwd,
		agentDir: launch.agentDir,
		...(fork
			? { fork: { systemPrompt: fork.systemPrompt, ...(fork.full && { full: { ...fork.full, task } }) } }
			: {}),
		...(fork?.images ? { promptImages: fork.images } : {}),
		prompt: launch.typed
			? TASK_TYPED_IN_PANE
			: launch.taskFrom === "user"
				? rpcRunMessageText({ kind: "user" }, record, launch.task)
				: (fork?.context ?? "") + task,
		model: { provider: launch.provider, id: launch.modelId, thinkingLevel: launch.thinkingLevel },
		generation: record.generation,
		...(launch.definition.runTokenBudget === undefined ? {} : { tokenBudget: launch.definition.runTokenBudget }),
		...(launch.sessionFile ? { sessionFile: launch.sessionFile } : {}),
		...(launch.parentPane
			? { pane: { session: runPaneSession(record.runId, record.generation), parent: launch.parentPane } }
			: {}),
	};
	storeLaunch(launch.runDir, spec);
	return spec;
}

function recoveredLaunch(record: Readonly<SubagentRunRecord>, launch: RpcLaunch, spec: RpcHostSpec): RpcHostSpec {
	const { parentPane } = launch;
	if (spec.pane?.parent === parentPane) return spec;
	const pane = parentPane
		? { session: runPaneSession(record.runId, record.generation), parent: parentPane }
		: undefined;
	const args =
		Boolean(pane) === Boolean(spec.pane)
			? spec.args
			: rpcArgs(launch, join(launch.runDir, "instructions.md"), runDefinitionPath(launch.runDir, record.generation));
	return { ...spec, args, pane };
}

export async function executeRpcRun(
	{ record, signal, controller }: SubagentRunExecuteParams,
	launch: RpcLaunch,
	deps: RpcRunDeps,
): Promise<SubagentRunOutcome> {
	const { workspace, recovered } = launch;
	const { pi } = launch.definition;
	let spec = prepareGeneration(record, launch);
	let relayed = relayedRunOutbox(launch.runDir, record.generation);
	const handed = new Map<number, HeldForGood>();
	const relay = () => {
		const pending = readRunOutbox(launch.runDir, record.generation, relayed);
		for (const message of pending) {
			if (handed.has(message.seq)) continue;
			if (message.kind === "typed") {
				deps.typed(message.text);
				handed.set(message.seq, () => true);
				continue;
			}
			if (message.kind === "progress") controller.updateProgress(message.content);
			handed.set(message.seq, message.kind === "progress" ? () => true : deps.relay(message));
		}
		let held = relayed;
		for (const { seq } of pending) {
			if (!handed.get(seq)?.()) break;
			handed.delete(seq);
			held = seq;
		}
		if (held === relayed) return;
		relayed = held;
		markRunOutboxRelayed(launch.runDir, record.generation, relayed);
	};
	const sealUnstartedGeneration = (keepWorktree = false) => {
		if (workspace && !launch.sessionFile && !launch.worktreeMade && !keepWorktree) {
			discardWorktree(workspace, { agentDir: launch.agentDir, runId: record.runId, runDir: launch.runDir });
		}
		const untaken = sealRunInbox(launch.runDir, record.generation).length;
		return untaken ? `; ${untakenText(untaken, launch.runDir, record.generation)}.` : "";
	};
	const didNotStart = (
		reason: string,
		missingPi = pi !== undefined && reason === piGone(pi.version),
	): SubagentRunOutcome => {
		if (record.deliveryMode === "background" && !deps.reports.awaited(record.runId)) deps.notStarted(reason);
		return {
			status: launch.sessionFile && !missingPi ? "closed" : "failed",
			summaryText: "",
			errorMessage: `It did not start: ${reason}${sealUnstartedGeneration(missingPi)}`,
			...(missingPi && { startFailure: "pi-gone" }),
			...(missingPi && launch.sessionFile && { transcriptPath: launch.sessionFile }),
		};
	};
	let contained: RunContainment | undefined;
	if (
		needsRunContainment(launch.definition.sandbox?.state) &&
		launch.tools.some((tool) => RUN_SANDBOX_RUNTIME_TOOLS.has(tool))
	) {
		const testStarted = Date.now();
		diag(launch.agentDir, "orchestrator.containment.start", { run: record.runId });
		const ready = await prepareRunContainment();
		diag(launch.agentDir, "orchestrator.containment", {
			run: record.runId,
			ms: Date.now() - testStarted,
			...(ready.ok ? {} : { refused: ready.reason }),
		});
		if (ready.ok) {
			contained = { helper: ready.helper, marker: runMachMarker(record.runId) };
			if (!recovered) {
				spec = { ...spec, contained: true };
				storeLaunch(launch.runDir, spec);
			}
		} else if (launch.tools.includes("bash")) {
			return didNotStart(`its shell cannot be contained (${ready.reason})`);
		}
	}
	const found = recovered ? generationState(launch.runDir, record.generation) : undefined;
	const taken = found && "hostPid" in found ? found.hostPid : undefined;
	const registered = Boolean(recovered && workspace && existsSync(workspace.root));
	if (
		workspace &&
		(!launch.sessionFile || launch.worktreeMade === false) &&
		!launch.worktreeMade &&
		!taken &&
		(!registered || (workspace.includeFrom && !spec.worktreeProvisioned))
	) {
		try {
			const missing = await materializeWorktree(workspace, { registered });
			if (missing.length) {
				const notice = `\n\nNo ignored paths matched these .pi/worktreeinclude patterns: ${missing.map((pattern) => JSON.stringify(pattern)).join(", ")}.`;
				if (spec.prompt === TASK_TYPED_IN_PANE) {
					const instructions = join(launch.runDir, "instructions.md");
					appendFileSync(instructions, notice);
				} else {
					const { fork } = spec;
					spec = { ...spec, prompt: spec.prompt + notice };
					if (fork?.full) spec.fork = { ...fork, full: { ...fork.full, task: fork.full.task + notice } };
				}
			}
			if (workspace.includeFrom) {
				spec = { ...spec, worktreeProvisioned: true };
				storeLaunch(launch.runDir, spec);
			}
		} catch (error) {
			if (launch.sessionFile) {
				discardWorktree(workspace, { agentDir: launch.agentDir, runId: record.runId, runDir: launch.runDir });
			}
			return didNotStart(
				`its worktree could not be made (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	const key = runQueueKey(record.runId, record.generation);
	if (recovered && !taken) {
		const checked = pi && checkPiInstall(pi);
		if (!checked?.ok) {
			await deps.slots.release(key).catch(() => {});
			return didNotStart(checked?.reason ?? "its pi installation was not recorded", true);
		}
	}
	const generationStartedAt = recovered ? (record.startedAt ?? Date.now()) : Date.now();
	const desired = recovered && !taken ? recoveredLaunch(record, launch, spec) : spec;
	const host = prepareRpcHost({ runDir: launch.runDir, spec: desired, pi });
	const turn = taken
		? { hostPid: taken }
		: await startInTurn(
				key,
				record.parentSessionId,
				{
					...host,
					...(contained && { contained: true }),
					...(desired !== spec && {
						recovery: { generation: desired.generation, args: desired.args, parentPane: desired.pane?.parent },
					}),
				},
				() =>
					spec.owner && !runOwnerAlive(spec.owner) ? "its orchestrator run's generation ended" : launch.recheck(),
				deps.slots,
				AbortSignal.any([signal, deps.handOff]),
			);
	if (!turn) {
		if (deps.handOff.aborted) return handedOff();
		return {
			status: "cancelled",
			summaryText: "",
			errorMessage: `It was stopped before it started${sealUnstartedGeneration()}`,
		};
	}
	if (!("hostPid" in turn)) {
		if ("refused" in turn) return didNotStart(turn.refused);
		const checked = pi && checkPiInstall(pi);
		if (checked && !checked.ok) return didNotStart(checked.reason, true);
		return didNotStart(`the daemon could not start it (${turn.error})`);
	}
	const now = () => generationState(launch.runDir, record.generation, turn.hostPid);
	if (recovered) {
		const started = now();
		if (started.at !== "unadmitted" && started.launch) spec = started.launch;
		if (spec.pane && launch.currentPane && spec.pane.parent !== launch.currentPane) {
			movePane(launch.runDir, record.generation, launch.currentPane);
		}
	}
	controller.markRunning(spec.pane ? "pane" : "rpc");
	const hostOf = (state: GenerationState) => ("hostPid" in state ? state.hostPid : turn.hostPid);
	const gone = (found?.at === "ended" || found?.at === "lost") && found.gone === true;
	const ended = (state: GenerationState) => gone || state.at === "ended" || state.at === "lost";
	const stored = (state: GenerationState) => ("hostPid" in state ? state : undefined);
	const asked = new Map<string, { request: RunApprovalRequest; pending: AbortController }>();
	const approvals = () => {
		for (const request of openRunApprovalRequests(launch.runDir, record.generation)) {
			markRunApprovalSeen(launch.runDir, record.generation, request.id);
			if (asked.has(request.id)) continue;
			const pending = new AbortController();
			asked.set(request.id, { request, pending });
			void deps
				.approve(request, pending.signal)
				.catch((): RunQuestionAnswer => "blocked")
				.then((answer) => {
					if (pending.signal.aborted) return;
					asked.delete(request.id);
					answerRunApproval(launch.runDir, record.generation, request, answer);
				});
		}
		for (const [id, { pending }] of asked) {
			if (!runApprovalWithdrawn(launch.runDir, record.generation, id)) continue;
			asked.delete(id);
			pending.abort();
		}
	};
	let awaiting = false;
	const paneActivity = (state: GenerationState) => {
		if (!spec.pane || state.at !== "hosted" || state.awaiting === awaiting) return;
		awaiting = state.awaiting;
		controller.updateActivity(awaiting ? "awaiting_input" : "working");
	};
	await until(
		() => {
			if (deps.handOff.aborted) return false;
			relay();
			approvals();
			const state = now();
			paneActivity(state);
			return ended(state);
		},
		AbortSignal.any([signal, deps.handOff]),
	);
	for (const { request, pending } of asked.values()) {
		pending.abort();
		if (!signal.aborted && !deps.handOff.aborted)
			answerRunApproval(launch.runDir, record.generation, request, "blocked");
	}
	if (deps.handOff.aborted) return handedOff();
	const last = now();
	const hostPid = hostOf(last);
	const off = launch.definition.sandbox?.state?.kind === "off";
	const sawUncertainCleanup = () => off && processCleanupUncertain(launch.runDir, record.generation);
	if (!ended(last)) stopRpcHost(hostPid);
	const terminated = gone
		? !contained || (await endRunProcesses(contained))
		: await endHostGroup(hostPid, contained, () => sawUncertainCleanup() && now().at === "ended");
	if (terminated) withdrawRunTextQuestions(launch.runDir, record.generation);
	if (deps.handOff.aborted) return handedOff();
	const childSession = spec.orchestrates ? nestedSessionId(launch.runDir, record.generation) : undefined;
	if (childSession && !(await stopNestedRuns(launch.agentDir, childSession))) {
		return {
			status: "failed",
			summaryText: "",
			errorMessage: "Could not confirm that all nested runs stopped.",
			transcriptPath: stored(now())?.sessionFile,
		};
	}
	const final = now();
	const state = stored(final);
	const exited = final.at === "ended" ? final : undefined;
	const cleanupUncertain = off && (!terminated || (state?.childPid !== undefined && !exited) || sawUncertainCleanup());
	if (terminated && contained) rmSync(runShellTmp(launch.agentDir, record.runId), { recursive: true, force: true });
	const notStarted = terminated ? state?.notStarted : undefined;
	if (notStarted) return didNotStart(notStarted);
	if (workspace && terminated && !cleanupUncertain && !launch.keepWorktree && !(signal.aborted && spec.owner)) {
		await releaseUnchangedWorktree(workspace, worktreeOwner(workspace, launch.agentDir, record.parentSessionId));
	}
	relay();
	const entries = state?.sessionFile ? sessionFileEntries(state.sessionFile) : undefined;
	const usage = entries && sessionUsage(entries, launch.definition.forkedThrough);
	if (usage) {
		controller.updateUsage(usage);
		deps.usage(state?.sessionId ?? record.runId, usage);
	}
	const evidence = await generationEvidence(launch.agentDir, launch.runDir, record.generation, {
		transcript: state?.sessionFile,
		startForPreAdmittedAtGenerations: generationStartedAt,
	});
	const workspaceLines = evidence.workspace?.lines ?? [];
	const workspaceNote = workspaceLines.length ? `\n${workspaceLines.join("\n")}` : "";
	const confirmedReport = state?.reportSeq === undefined ? undefined : evidence.report;
	if (cleanupUncertain && (signal.aborted || (exited && !confirmedReport && !exited.idle))) {
		sealRunInbox(launch.runDir, record.generation);
		return {
			status: signal.aborted ? "cancelled" : "failed",
			summaryText: confirmedReport?.text ?? "",
			processCleanupUncertain: true,
			errorMessage: `${PROCESS_CLEANUP_UNCERTAIN}${workspaceNote}`,
			transcriptPath: state?.sessionFile,
		};
	}
	if (!terminated && !cleanupUncertain) {
		sealRunInbox(launch.runDir, record.generation);
		return {
			status: "failed",
			summaryText: confirmedReport?.text ?? "",
			errorMessage: `Its processes did not all end, even killed: ${contained ? `process group ${hostPid}, or a process its commands started,` : `process group ${hostPid}`} still runs. Nothing confirms its work stopped.${workspaceNote}`,
			transcriptPath: state?.sessionFile,
		};
	}
	if (exited?.idle) {
		sealRunInbox(launch.runDir, record.generation);
		const earlier = readRunReports(launch.runDir, 0).at(-1)?.text ?? "";
		return {
			status: "closed",
			summaryText: earlier,
			transcriptPath: exited.sessionFile,
			...(cleanupUncertain ? { processCleanupUncertain: true, errorMessage: PROCESS_CLEANUP_UNCERTAIN } : {}),
		};
	}
	if (!exited || !confirmedReport) {
		sealRunInbox(launch.runDir, record.generation);
		const cleanupNote = cleanupUncertain ? ` ${PROCESS_CLEANUP_UNCERTAIN}` : "";
		const cleanup = cleanupUncertain ? { processCleanupUncertain: true as const } : {};
		if (signal.aborted) {
			return {
				status: "cancelled",
				summaryText: "",
				errorMessage: `Its work was stopped, and nothing of it runs any more; no Report was stored.${workspaceNote}`,
				transcriptPath: state?.sessionFile,
				budgetReached: state?.budgetReached,
			};
		}
		if (exited?.budgetReached) {
			return {
				status: "failed",
				summaryText: "",
				errorMessage: `The run reached its token budget, but no Report was stored.${workspaceNote}`,
				transcriptPath: exited.sessionFile,
				budgetReached: true,
			};
		}
		if (!recovered) {
			return {
				status: "failed",
				summaryText: confirmedReport?.text ?? "",
				...cleanup,
				errorMessage: `The run's host ended before its pi did; see rpc-host.error and rpc-child.stderr in ${launch.runDir}.${cleanupNote}${workspaceNote}`,
				transcriptPath: state?.sessionFile,
			};
		}
		const uncertain = `its host ended with no Report stored, so what its work did by then is uncertain, side effects included; it is not started again. Its transcript says how far it got: ${state?.sessionFile ?? "none was stored"}`;
		deps.lost(uncertain);
		return {
			status: "failed",
			summaryText: "",
			...cleanup,
			errorMessage: `${uncertain[0].toUpperCase()}${uncertain.slice(1)}; see also rpc-host.error and rpc-child.stderr in ${launch.runDir}.${cleanupNote}${workspaceNote}`,
			transcriptPath: state?.sessionFile,
		};
	}
	const outcome: PiSettlement = confirmedReport.outcome ?? { status: "failed", error: "no outcome was stored" };
	controller.markDelivered(confirmedReport.seq);
	controller.updateProgress(confirmedReport.text);
	const fullReport = storedRunReportTextPath(launch.runDir, confirmedReport.seq);
	const subtree =
		launch.tools.includes(DELEGATE_TOOL) && exited.sessionId
			? readRunUsageLedger(launch.agentDir, exited.sessionId)
			: undefined;
	const reviewed = (how: string) => `Integration: once you have reviewed its changes, ${how} to your checkout.`;
	const completed = record.chain && readChainResult(launch.agentDir, record.parentSessionId, record.chain)?.completed;
	const integration =
		!evidence.workspace ||
		!settledWithoutError(outcome) ||
		cleanupUncertain ||
		launch.keepWorktree ||
		!existsSync(evidence.workspace.root)
			? undefined
			: !record.chain
				? reviewed(`subagent_integrate "${launch.name}" applies them`)
				: completed
					? reviewed(`subagent_integrate "${record.chain}" applies its chain's changes`)
					: completed === false
						? `Integration: its chain ${record.chain} halted, so its changes are not ready to integrate. ${haltedIntegration(record.chain)}`
						: undefined;
	const runtime = [
		"---",
		`Outcome: ${outcome.status}${settledWithoutError(outcome) ? ": its pi settled its work without an error. What the run says above is its own claim; the runtime verified none of it." : `: ${cutReason(outcome.error)}.`}`,
		`Process: exited with ${exited.exit.signal ? `signal ${exited.exit.signal}` : `code ${exited.exit.code}`}, after its Report was stored: ${cleanupUncertain ? PROCESS_CLEANUP_UNCERTAIN : NOTHING_TO_CLOSE}`,
		...checksLines(launch.tools, "ran" in evidence.commands ? evidence.commands.ran : []),
		...(evidence.workspace ? workspaceLines : ["Changes: none: it had no tool that changes files."]),
		...(integration ? [integration] : []),
		...(usage && subtree?.runCount
			? [
					`Run usage: ${usage.totalTokens} tokens`,
					`Subtree usage: ${subtree.usage.totalTokens} tokens across ${subtree.runCount} ${subtree.runCount === 1 ? "run" : "runs"}`,
				]
			: []),
		`Transcript: ${exited.sessionFile ?? "none"}`,
		`Report: ${fullReport}`,
		...(confirmedReport.untaken
			? [`Untaken: ${untakenText(confirmedReport.untaken, launch.runDir, record.generation)}.`]
			: []),
	].join("\n");
	const text = `${boundedClaim(confirmedReport.text, MAX_RUN_REPORT_BYTES - bytes(runtime) - 1, fullReport)}\n${runtime}`;
	const message: Extract<SessionMessage, { kind: "report" }> = {
		type: "session_message",
		kind: "report",
		from: record.runId,
		text,
		seq: confirmedReport.seq,
		...(usage ? { usage } : {}),
		...(exited.sessionId ? { sessionId: exited.sessionId } : {}),
	};
	const delivered = (record.lastDeliveredSeq ?? 0) >= confirmedReport.seq;
	if (!signal.aborted && !delivered && !deps.reports.take(record.runId, message)) deps.notify(message);
	return {
		status: signal.aborted && !settledWithoutError(outcome) ? "cancelled" : "closed",
		summaryText: confirmedReport.text,
		transcriptPath: exited.sessionFile,
		budgetReached: exited.budgetReached,
		...(cleanupUncertain
			? { processCleanupUncertain: true, errorMessage: `${PROCESS_CLEANUP_UNCERTAIN}${workspaceNote}` }
			: settledWithoutError(outcome)
				? {}
				: { errorMessage: `${cutReason(outcome.error)}${workspaceNote}` }),
	};
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function boundedClaim(text: string, room: number, fullReport: string): string {
	if (bytes(text) <= room) return text;
	const cut = `\n[Cut short; its full Report: ${fullReport}]`;
	return `${truncateUtf8Safe(text, Math.max(0, room - bytes(cut))).text}${cut}`;
}

function cutReason(error: string): string {
	const { text, truncated } = truncateUtf8Safe(error, MAX_REASON_BYTES);
	return truncated ? `${text} […]` : text;
}
