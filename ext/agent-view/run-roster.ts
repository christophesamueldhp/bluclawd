import type { InstanceSummary } from "../../daemon/ipc/protocol.ts";
import { processAlive } from "../../daemon/processes.ts";
import type { AgentRow } from "../../daemon/rows.ts";
import { runPaneSession } from "../../daemon/run-queue.ts";
import { readRunHost } from "../subagents/generation-state.ts";
import { isTerminalSubagentStatus } from "../subagents/runs.ts";
import { listPersistedRunRecords, subagentRunDir } from "../subagents/storage.ts";

export function withStoredRuns(agentDir: string, instances: InstanceSummary[], roots: AgentRow[]): InstanceSummary[] {
	const panes = new Map(instances.flatMap((instance) => (instance.pane ? [[instance.pane, instance]] : [])));
	const managedPanes = new Map<string, InstanceSummary>();
	const stored: InstanceSummary[] = [];
	const visited = new Set<string>();
	const visit = (sessionId: string, parent: string) => {
		if (visited.has(sessionId)) return;
		visited.add(sessionId);
		for (const run of listPersistedRunRecords(agentDir, sessionId)) {
			if (isTerminalSubagentStatus(run.status) || !run.kind) continue;
			const pane = run.kind === "pane" ? runPaneSession(run.runId, run.generation) : undefined;
			const instance = pane && panes.get(pane);
			if (instance && pane) {
				managedPanes.set(instance.id, { ...instance, parent });
				if (instance.sessionId) visit(instance.sessionId, pane);
				continue;
			}
			const host = readRunHost(subagentRunDir(agentDir, sessionId, run.runId), run.generation, pane !== undefined);
			if (host && (host.exit || !processAlive(host.hostPid))) continue;
			if (!host && run.status !== "starting") continue;
			const id = pane ?? `rpc:${run.runId}`;
			stored.push({
				id,
				parent,
				pane,
				cwd: run.cwd,
				label: run.name ?? run.agentName,
				status: run.status === "running" ? "online" : run.status,
				activity: host?.awaiting ? "awaiting_input" : (run.activity ?? "working"),
				detail: run.lastProgressText ?? (pane ? "" : "RPC run"),
				sessionFile: host?.sessionFile,
				createdAt: new Date(run.admittedAt).toISOString(),
			});
			if (host?.sessionId) visit(host.sessionId, id);
		}
	};
	for (const root of roots) {
		if (root.alive && root.sessionId) visit(root.sessionId, root.pane ?? root.id);
	}
	return [...instances.map((instance) => managedPanes.get(instance.id) ?? instance), ...stored];
}
