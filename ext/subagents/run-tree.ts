import { readFileSync } from "node:fs";
import { OrchestratorClient } from "../../daemon/orchestrator-client.ts";
import { runMachMarker } from "../../daemon/run-members.ts";
import { runQueueKey } from "../../daemon/run-queue.ts";
import { endRunProcesses, prepareRunContainment, type RunContainment } from "../sandbox/run-containment.ts";
import { generationDefinition, generationState, runProcessesLeft } from "./generation-state.ts";
import { buildSubagentResultEnvelope } from "./results.ts";
import { sealRunInbox } from "./run-mailbox.ts";
import { PROCESS_CLEANUP_UNCERTAIN, processCleanupUncertain } from "./run-process-reaper.ts";
import { endHostGroup, stopRpcHost } from "./run-processes.ts";
import { formatRunLabel, isTerminalSubagentStatus, type SubagentRunRecord } from "./runs.ts";
import {
	listChainPlans,
	listPersistedRunRecords,
	newestRunSession,
	readPersistedRunRecord,
	readRunReports,
	subagentRunDir,
	writeAtomicPrivateFile,
	writeFullSubagentReport,
	writePersistedRunRecord,
} from "./storage.ts";

const STOP_REASON = "Its orchestrator run's generation ended.";

export function nestedSessionId(runDir: string, generation: number): string | undefined {
	const state = generationState(runDir, generation);
	if ("sessionId" in state && state.sessionId) return state.sessionId;
	const transcript = newestRunSession(runDir);
	if (!transcript) return undefined;
	try {
		const header: unknown = JSON.parse(readFileSync(transcript, "utf8").split("\n", 1)[0]);
		if (header && typeof header === "object" && "id" in header && typeof header.id === "string") return header.id;
	} catch {}
	return undefined;
}

export async function stopNestedRuns(
	agentDir: string,
	sessionId: string,
	visited = new Set<string>(),
): Promise<boolean> {
	if (visited.has(sessionId)) return true;
	visited.add(sessionId);
	for (const { path, plan } of listChainPlans(agentDir, sessionId)) {
		if (!plan.settled && !plan.stopped) writeAtomicPrivateFile(path, JSON.stringify({ ...plan, stopped: true }));
	}
	const stopped = await Promise.all(
		listPersistedRunRecords(agentDir, sessionId).map((run) => stopNestedRun(agentDir, run, visited)),
	);
	return stopped.every(Boolean);
}

export function nestedRuns(agentDir: string, root: Readonly<SubagentRunRecord>): SubagentRunRecord[] {
	const seen = new Set([root.runId]);
	const visit = (run: Readonly<SubagentRunRecord>): SubagentRunRecord[] => {
		const sessionId = nestedSessionId(subagentRunDir(agentDir, run.parentSessionId, run.runId), run.generation);
		if (!sessionId) return [];
		return listPersistedRunRecords(agentDir, sessionId).flatMap((child) => {
			if (seen.has(child.runId)) return [];
			seen.add(child.runId);
			return [...visit(child), child];
		});
	};
	return visit(root);
}

export function stoppedNestedRunLabels(agentDir: string, sessionId: string): string[] {
	return listPersistedRunRecords(agentDir, sessionId)
		.filter((run) => run.status === "cancelled" && run.transcriptPath)
		.map(formatRunLabel);
}

async function stopNestedRun(agentDir: string, run: SubagentRunRecord, visited: Set<string>): Promise<boolean> {
	const { runId, parentSessionId, generation } = run;
	const runDir = subagentRunDir(agentDir, parentSessionId, runId);
	const state = generationState(runDir, generation);
	const left = runProcessesLeft(runDir);
	if (left?.host) stopRpcHost(left.group);
	const wasActive = !isTerminalSubagentStatus(run.status);
	if (wasActive) sealRunInbox(runDir, generation);
	let contained: RunContainment | undefined;
	if ((wasActive || left) && "launch" in state && state.launch?.contained) {
		const ready = await prepareRunContainment();
		if (ready.ok) contained = { helper: ready.helper, marker: runMachMarker(runId) };
	}
	if (wasActive && !left) {
		await new OrchestratorClient().releaseRun(runQueueKey(runId, generation)).catch(() => {});
	}
	const off = generationDefinition(runDir, generation)?.sandbox?.state?.kind === "off";
	const markedUncertain = () => off && processCleanupUncertain(runDir, generation);
	const stopped = left
		? await endHostGroup(
				left.group,
				contained,
				() => markedUncertain() && generationState(runDir, generation).at === "ended",
			)
		: !contained || (await endRunProcesses(contained));
	const final = generationState(runDir, generation);
	const uncertain = off && (!stopped || markedUncertain() || (final.at === "lost" && final.childPid !== undefined));
	const childSession = nestedSessionId(runDir, generation);
	const descendantsStopped = childSession === undefined || (await stopNestedRuns(agentDir, childSession, visited));
	if ((!stopped && !uncertain) || !descendantsStopped) return false;
	const current = readPersistedRunRecord(agentDir, parentSessionId, runId);
	if (!current || current.generation !== generation || isTerminalSubagentStatus(current.status)) return !uncertain;
	const claim = readRunReports(runDir, 0)
		.filter((report) => report.generation === generation)
		.at(-1);
	const completed = claim?.outcome?.status === "completed";
	const ended: SubagentRunRecord = {
		...current,
		status: completed ? "closed" : "cancelled",
		endedAt: Date.now(),
		transcriptPath: newestRunSession(runDir) ?? current.transcriptPath,
		summaryText: claim?.text ?? current.summaryText,
		stopReason: current.stopReason ?? (completed ? undefined : STOP_REASON),
		...(uncertain ? { processCleanupUncertain: true, errorMessage: PROCESS_CLEANUP_UNCERTAIN } : {}),
	};
	const report = writeFullSubagentReport(agentDir, ended, buildSubagentResultEnvelope(ended).fullReportText);
	if (report.ok) ended.reportPath = report.reportPath;
	return writePersistedRunRecord(agentDir, ended).ok && !uncertain;
}
