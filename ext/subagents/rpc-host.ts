import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OrchestratorClient } from "../../daemon/orchestrator-client.ts";
import { checkPiInstall, type PiInstall, piGone, readPiInstall } from "../../daemon/pi-install.ts";
import type { RpcHostSpec } from "../../daemon/run-host-spec.ts";
import { hostSafeEnv, type RunHostLaunch, runQueueKey } from "../../daemon/run-queue.ts";
import { PANE_ENV, PARENT_ENV, RUN_HOST_ENV, RUN_PANE_ENV, Tmux } from "../../daemon/tmux.ts";
import { diag, keptByRuns } from "../_shared/diag.ts";
import { type GenerationRecord, promptsFirst, type StartedPi, startGeneration } from "./generation-protocol.ts";
import { claimGeneration, generationUsesProcessReaper, type HostSeat, runOwnerAlive } from "./generation-state.ts";
import { NESTED_WORK_STATUS, RPC_PROVIDER_EXTENSIONS_ENV, RUN_OWNER_ENV, RUN_SLOT_ENV } from "./nested-runtime.ts";
import {
	APPROVAL_CHECK_MS,
	dialogAnswer,
	isTypedRunQuestion,
	ORCHESTRATOR_ABSENT_AFTER_MS,
	type RunApprovalRequest,
	type RunQuestionAnswer,
	runApprovalAnswer,
	runApprovalSeenAt,
	runDialogAsked,
	storeRunApprovalRequest,
	withdrawRunApproval,
	withdrawRunTextQuestions,
} from "./run-approvals.ts";
import { sealRunInbox } from "./run-mailbox.ts";
import { noteProcessCleanupUncertain, watchRunProcesses } from "./run-process-reaper.ts";
import { STOP_GRACE_MS, until } from "./run-processes.ts";
import { bestEffort, type PiSettlement, tryTmux } from "./runs.ts";
import { storeRunReport, writeAtomicPrivateFile } from "./storage.ts";
import { RUN_BUDGET_DIR_ENV } from "./token-budget.ts";

export type { RpcHostSpec } from "../../daemon/run-host-spec.ts";

export interface RpcHostState {
	hostPid: number;
	generation?: number;
	hostStarted?: string;
	childPid?: number;
	fullFork?: true;
	/** The run's session; pi writes the file only once it holds a message. */
	sessionFile?: string;
	sessionId?: string;
	outcome?: PiSettlement;
	reportSeq?: number;
	budgetReached?: true;
	processCaptureDone?: true;
	exit?: { code: number | null; signal: string | null };
	idle?: true;
	notStarted?: string;
}

export type PaneChildState = GenerationRecord & {
	awaiting?: boolean;
};

export const PANE_ENDED = "its pane was ended";

const stderrPath = (runDir: string) => join(runDir, "rpc-child.stderr");
export const noteRunError = (runDir: string, text: string): void =>
	appendFileSync(stderrPath(runDir), `${text}\n`, { mode: 0o600 });
export { ORCHESTRATOR_ABSENT_AFTER_MS } from "./run-approvals.ts";

const DIALOGS = ["select", "confirm", "input", "editor"];
const HOST_FILE = fileURLToPath(import.meta.url);

export function prepareRpcHost({
	runDir,
	spec,
	pi,
}: {
	runDir: string;
	spec: RpcHostSpec;
	pi?: PiInstall;
}): RunHostLaunch {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			(entry): entry is [string, string] =>
				entry[1] !== undefined &&
				(keptByRuns(entry[0]) || (spec.orchestrates === true && entry[0] === RPC_PROVIDER_EXTENSIONS_ENV)),
		),
	);
	return { runDir, env, ...(!spec.owner && pi && { pi }), ...(spec.pane ? { pane: spec.pane.session } : {}) };
}

const ENDPOINT_ENV = ["PI_SERVER_DIR", "TMUX", "TMUX_PANE"];

function childEnv(env: NodeJS.ProcessEnv, runDir: string, spec: RpcHostSpec): NodeJS.ProcessEnv {
	const kept = Object.fromEntries(
		Object.entries(hostSafeEnv(env)).filter(
			([key]) =>
				(keptByRuns(key) && !ENDPOINT_ENV.includes(key)) ||
				(spec.orchestrates && (key === "PI_SERVER_DIR" || key === RPC_PROVIDER_EXTENSIONS_ENV)),
		),
	);
	return {
		...kept,
		PI_CODING_AGENT_DIR: spec.agentDir,
		...(spec.orchestrates ? { [RUN_OWNER_ENV]: JSON.stringify({ runDir, generation: spec.generation }) } : {}),
		...(spec.orchestrates || spec.pane ? { [RUN_SLOT_ENV]: runQueueKey(basename(runDir), spec.generation) } : {}),
	};
}

function paneChildEnv(
	launched: Record<string, string>,
	own: NodeJS.ProcessEnv,
	runDir: string,
	pane: NonNullable<RpcHostSpec["pane"]>,
	spec: RpcHostSpec,
): NodeJS.ProcessEnv {
	const kept = Object.entries(hostSafeEnv(own)).filter(
		(entry): entry is [string, string] =>
			entry[1] !== undefined && (ENDPOINT_ENV.includes(entry[0]) || /^PI_\w*(DIR|ROOT)$/.test(entry[0])),
	);
	return {
		...childEnv(launched, runDir, spec),
		...Object.fromEntries(kept),
		PI_CODING_AGENT_DIR: spec.agentDir,
		[RUN_PANE_ENV]: runDir,
		[RUN_HOST_ENV]: String(process.pid),
		[PANE_ENV]: pane.session,
		[PARENT_ENV]: pane.parent,
	};
}

type RpcRecord = { type: string; id?: string; [key: string]: unknown };

/** pi's RPC over the child's stdio: strict JSONL, split on LF only, as pi frames it. */
function connect(child: ChildProcess, onEvent: (event: RpcRecord) => void) {
	const pending = new Map<string, { resolve: (record: RpcRecord) => void; reject: (error: Error) => void }>();
	let nextId = 0;
	let buffer = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		buffer += chunk;
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			const line = buffer.slice(0, at).replace(/\r$/, "");
			buffer = buffer.slice(at + 1);
			if (!line) continue;
			let record: RpcRecord;
			try {
				record = JSON.parse(line) as RpcRecord;
			} catch {
				continue;
			}
			const waiter = record.type === "response" && record.id ? pending.get(record.id) : undefined;
			if (waiter && record.id) {
				pending.delete(record.id);
				waiter.resolve(record);
			} else onEvent(record);
		}
	});
	child.on("exit", () => {
		for (const waiter of pending.values()) waiter.reject(new Error("the run's pi exited"));
		pending.clear();
	});
	return (command: Record<string, unknown>): Promise<RpcRecord> =>
		new Promise((resolve, reject) => {
			const id = `host-${++nextId}`;
			pending.set(id, { resolve, reject });
			child.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
		});
}

function setSessionCwd({ cwd, sessionFile }: RpcHostSpec): void {
	if (!sessionFile) return;
	const transcript = readFileSync(sessionFile, "utf8");
	const end = transcript.indexOf("\n");
	const header: unknown = JSON.parse(transcript.slice(0, end));
	if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session") {
		throw new Error("the saved conversation has no session header");
	}
	if ("cwd" in header && header.cwd === cwd) return;
	writeAtomicPrivateFile(sessionFile, JSON.stringify({ ...header, cwd }) + transcript.slice(end));
}

function generationProcesses(runDir: string, generation: number, child: ChildProcess) {
	const reaper = generationUsesProcessReaper(runDir, generation) ? watchRunProcesses(child) : undefined;
	const signal = async (requested: NodeJS.Signals) => {
		if (reaper) await reaper.capture();
		child.kill(requested);
	};
	return {
		watching: reaper !== undefined,
		stop(requested: NodeJS.Signals) {
			void signal(requested);
			setTimeout(() => void signal("SIGKILL"), STOP_GRACE_MS).unref();
		},
		async capture() {
			await reaper?.capture();
		},
		async reap() {
			if (reaper && !(await reaper.reap())) noteProcessCleanupUncertain(runDir, generation);
		},
	};
}

async function host(runDir: string, expectedVersion: string | undefined): Promise<void> {
	const seat = claimGeneration(runDir);
	if (!seat) return;
	const { spec } = seat;
	try {
		setSessionCwd(spec);
	} catch (error) {
		seat.save({ notStarted: `its saved conversation could not be opened in ${spec.cwd} (${String(error)})` });
		return;
	}
	diag(spec.agentDir, "host.start", { run: basename(runDir), pane: spec.pane !== undefined });
	const owner = spec.owner;
	if (owner && !runOwnerAlive(owner)) {
		seat.save({ notStarted: "its orchestrator run's generation ended" });
		return;
	}
	const checkOwner =
		owner &&
		setInterval(() => {
			if (runOwnerAlive(owner)) return;
			clearInterval(checkOwner);
			process.kill(process.pid, "SIGTERM");
		}, 500);
	try {
		const root = process.env.PI_PACKAGE_ROOT;
		const checked =
			root && expectedVersion !== undefined ? checkPiInstall({ root, version: expectedVersion }) : undefined;
		if (checked && !checked.ok) {
			seat.save({ notStarted: checked.reason });
			return;
		}
		const pi = checked?.install ?? (root && readPiInstall(root));
		if (!pi) {
			seat.save({ notStarted: expectedVersion ? piGone(expectedVersion) : "its pi installation was not found" });
			return;
		}
		const snapshot = spec.fork?.full;
		const full = snapshot?.version === pi.version ? snapshot : undefined;
		if (snapshot && !full) rmSync(snapshot.source, { force: true });
		const command = [
			pi.entry,
			...spec.args,
			...(full ? ["--fork", full.source] : spec.fork ? ["--system-prompt", spec.fork.systemPrompt] : []),
		];
		if (spec.pane) {
			if (full) seat.save({ fullFork: true });
			await paneHost(runDir, seat, spec.pane, command);
		} else {
			await rpcHost(runDir, seat, command, full ? { ...spec, prompt: full.task, promptImages: undefined } : spec);
		}
	} finally {
		clearInterval(checkOwner);
		if (spec.orchestrates) {
			const { nestedSessionId, stopNestedRuns } = await import("./run-tree.ts");
			const sessionId = nestedSessionId(runDir, spec.generation);
			if (sessionId) await stopNestedRuns(spec.agentDir, sessionId);
		}
	}
}

async function rpcHost(runDir: string, seat: HostSeat, command: string[], spec: RpcHostSpec): Promise<void> {
	const env = childEnv(process.env, runDir, spec);
	if (spec.tokenBudget !== undefined) env[RUN_BUDGET_DIR_ENV] = runDir;
	const child = spawn(process.execPath, command, {
		cwd: spec.cwd,
		env,
		stdio: ["pipe", "pipe", openSync(stderrPath(runDir), "a", 0o600)],
	});
	const processes = generationProcesses(runDir, spec.generation, child);
	const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
		child.on("exit", (code, signal) => resolve({ code, signal }));
		// A pi that could not be spawned never exits, so the reason goes where its stderr would have gone.
		child.on("error", (error) => {
			appendFileSync(stderrPath(runDir), `${error.message}\n`);
			resolve({ code: null, signal: null });
		});
	});
	seat.save({ childPid: child.pid });
	diag(spec.agentDir, "host.spawned", { run: basename(runDir), child: child.pid });

	const approvals = new Map<string, { request: RunApprovalRequest; asked: number }>();
	let dialogsClosed = false;
	const answerDialog = (id: string, answer: RunQuestionAnswer | undefined) => {
		const pending = approvals.get(id);
		approvals.delete(id);
		if (child.stdin?.writable) {
			child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...dialogAnswer(answer) })}\n`);
		}
		if (pending && (answer === "blocked" || isTypedRunQuestion(pending.request))) {
			withdrawRunApproval(runDir, spec.generation, pending.request);
		}
	};
	const checkApprovals = () => {
		for (const [id, { request, asked }] of approvals) {
			const now = Date.now();
			if (request.kind === "input" && request.timeout && now - asked >= request.timeout) {
				answerDialog(id, "blocked");
				continue;
			}
			const answer = runApprovalAnswer(runDir, spec.generation, id);
			if (answer) answerDialog(id, answer);
			else if (
				now - Math.max(asked, runApprovalSeenAt(runDir, spec.generation, id)) >
				ORCHESTRATOR_ABSENT_AFTER_MS
			) {
				answerDialog(id, "blocked");
			}
		}
	};
	const withdrawApprovals = () => {
		dialogsClosed = true;
		for (const [id, { request }] of approvals) {
			if (isTypedRunQuestion(request)) answerDialog(id, "blocked");
			else withdrawRunApproval(runDir, spec.generation, request);
		}
		approvals.clear();
	};
	const watching = setInterval(checkApprovals, APPROVAL_CHECK_MS);

	let reported: () => void = () => {};
	const stored = new Promise<void>((resolve) => {
		reported = resolve;
	});
	let agentBusy = false;
	const work = startGeneration({
		runDir,
		spec,
		link: {
			/**
			 * A prompt steers pi at its next safe point when it works and starts it when it is idle, because a bare steer would
			 * wait on an idle pi for a prompt that never comes.
			 */
			give: async (text, images) => {
				const reply = await request({ type: "prompt", message: text, images, streamingBehavior: "steer" });
				return reply.success ? true : { refused: reply.error === undefined ? undefined : String(reply.error) };
			},
			quiet: async () => {
				const now = (await request({ type: "get_state" })).data as {
					isStreaming?: boolean;
					pendingMessageCount?: number;
				};
				return !agentBusy && !now.isStreaming && !now.pendingMessageCount;
			},
			availableModels: async () =>
				((await request({ type: "get_available_models" })).data as { models?: { provider: string; id: string }[] })
					.models ?? [],
		},
		save: seat.save,
		ended: () => reported(),
	});

	let stopped = false;
	process.on("SIGTERM", () => {
		stopped = true;
		work.stop();
		withdrawApprovals();
		// pi ends its work in order on a SIGTERM, its shell commands included.
		processes.stop("SIGTERM");
	});
	void exited.then((exit) =>
		work.end(
			stopped
				? { status: "stopped", error: "its work was stopped" }
				: {
						status: "failed",
						error: `its pi exited first (${exit.signal ?? `code ${exit.code}`}): ${stderrTail(runDir)}`,
					},
		),
	);

	const request = connect(child, (event) => {
		if (event.type === "agent_start") agentBusy = true;
		if (event.type === "message_end") work.messageEnded(event.message as Parameters<typeof work.messageEnded>[0]);
		if (event.type === "tool_execution_end")
			work.toolEnded({ toolName: event.toolName, isError: event.isError, result: event.result });
		if (event.type === "agent_settled") {
			agentBusy = false;
			if (stopped) work.end({ status: "stopped", error: "its work was stopped" });
			else void work.settled(event.aborted === true);
		}
		if (
			spec.orchestrates &&
			event.type === "extension_ui_request" &&
			event.method === "setStatus" &&
			event.statusKey === NESTED_WORK_STATUS
		) {
			work.nestedWorkChanged(event.statusText === "Waiting");
		}
		if (
			event.type === "extension_ui_request" &&
			typeof event.id === "string" &&
			DIALOGS.includes(String(event.method))
		) {
			const asked = Date.now();
			const ask = dialogsClosed ? undefined : runDialogAsked(event);
			const request = ask && { ...ask, id: event.id };
			if (request && storeRunApprovalRequest(runDir, spec.generation, request)) {
				approvals.set(request.id, { request, asked });
			} else answerDialog(event.id, undefined);
		}
	});
	request({ type: "get_state" }).then(
		async (reply) => {
			await work.started(reply.data as StartedPi);
			if (!promptsFirst(spec)) work.end();
		},
		() => {},
	);

	await stored;
	clearInterval(watching);
	withdrawApprovals();
	await processes.capture();
	child.stdin?.end();
	const exit = await exited;
	withdrawRunTextQuestions(runDir, spec.generation);
	await processes.reap();
	seat.save({ exit });
}

async function paneHost(
	runDir: string,
	seat: HostSeat,
	pane: NonNullable<RpcHostSpec["pane"]>,
	command: string[],
): Promise<void> {
	const { spec } = seat;
	// Ctrl+C reaches the pane's process group while its pi does not hold the terminal, so it is not the host's to act on.
	process.on("SIGINT", () => {});
	// Its pane ended from outside, as by tmux kill-session, hangs its process group up. The hang-up may reach the host
	// alone, its pane's session leader, so its pi is passed it.
	let paneEnded = false;
	let processes: ReturnType<typeof generationProcesses> | undefined;
	process.on("SIGHUP", () => {
		paneEnded = true;
		processes?.stop("SIGHUP");
	});
	let launched: Record<string, string>;
	try {
		launched = await new OrchestratorClient().takeRunEnv(pane.session);
	} catch (error) {
		seat.save({
			notStarted: `the daemon restarted, or could not be reached, between launching the run's host and that host taking the run's environment (${error instanceof Error ? error.message : String(error)})`,
		});
		return;
	}
	if (paneEnded) {
		seat.save({ notStarted: `${PANE_ENDED} before its pi started` });
		return;
	}
	const saidBefore = stderrSize(runDir);
	const child = spawn(process.execPath, command, {
		cwd: spec.cwd,
		env: paneChildEnv(launched, process.env, runDir, pane, spec),
		stdio: "inherit",
	});
	processes = generationProcesses(runDir, spec.generation, child);
	const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
		child.on("exit", (code, signal) => resolve({ code, signal }));
		child.on("error", (error) => {
			appendFileSync(stderrPath(runDir), `${error.message}\n`);
			resolve({ code: null, signal: null });
		});
	});
	seat.save({ childPid: child.pid });
	diag(spec.agentDir, "host.spawned", { run: basename(runDir), child: child.pid });
	let stopped = false;
	process.on("SIGTERM", () => {
		stopped = true;
		sealRunInbox(runDir, spec.generation);
		processes?.stop("SIGTERM");
	});
	const childExited = new AbortController();
	const capture = processes.watching
		? until(seat.childSettled, childExited.signal).then(async (settled) => {
				if (!settled || childExited.signal.aborted) return;
				await processes.capture();
				bestEffort(() => seat.save({ processCaptureDone: true }));
			})
		: undefined;
	const exit = await exited;
	childExited.abort();
	await capture;
	await processes.reap();
	const stored = seat.takeChild();
	const settled = exit.code === 0 && stored.outcome !== undefined;
	let failed: Pick<RpcHostState, "outcome" | "reportSeq"> = {};
	if (stored.reportSeq === undefined && !stored.idle && !settled) {
		sealRunInbox(runDir, spec.generation);
		const outcome: PiSettlement = stopped
			? { status: "stopped", error: "its work was stopped" }
			: paneEnded
				? { status: "stopped", error: PANE_ENDED }
				: {
						status: "failed",
						error: `its pi exited before its work settled (${exit.signal ?? `code ${exit.code}`})${saidSince(runDir, saidBefore)}`,
					};
		failed = {
			outcome,
			reportSeq: storeRunReport(runDir, {
				text: "",
				outcome,
				sessionId: stored.sessionId,
				generation: spec.generation,
			}),
		};
	}
	seat.save({ ...failed, exit });
	const socket = process.env.TMUX?.split(",")[0];
	if (!socket) return;
	tryTmux(() =>
		new Tmux(dirname(socket), undefined, { timeoutMs: 2000 }).moveClients(
			pane.session,
			seat.paneParent() ?? pane.parent,
		),
	);
}

export const stderrSize = (runDir: string): number => {
	try {
		return statSync(stderrPath(runDir)).size;
	} catch {
		return 0;
	}
};

export function saidSince(runDir: string, from: number): string {
	try {
		const text = readFileSync(stderrPath(runDir)).subarray(from).toString("utf8").trim();
		return text ? `: ${text.split("\n").slice(-5).join("\n")}` : "";
	} catch {
		return "";
	}
}

export function stderrTail(runDir: string): string {
	try {
		return readFileSync(stderrPath(runDir), "utf8").trim().split("\n").slice(-5).join("\n") || "no output";
	} catch {
		return "no output";
	}
}

/** Whether this module runs as the host. Node gives the entry by its real path, which an install may link to. */
function isEntry(): boolean {
	try {
		return realpathSync(process.argv[1] ?? "") === realpathSync(HOST_FILE);
	} catch {
		return false;
	}
}

if (isEntry()) {
	const runDir = process.argv[2];
	host(runDir, process.argv[3]).then(
		() => process.exit(0),
		(error: unknown) => {
			try {
				writeFileSync(join(runDir, "rpc-host.error"), String(error instanceof Error ? error.stack : error));
			} finally {
				process.exit(1);
			}
		},
	);
}
