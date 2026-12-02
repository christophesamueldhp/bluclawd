import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RunDirectory } from "./directory.ts";
import { runProcessesLeft, runWorkspace } from "./generation-state.ts";
import type { ParentScope } from "./parent-scope.ts";
import { nestedRuns } from "./run-tree.ts";
import { within } from "./run-workspace.ts";
import { cleanWorktree, inspectWorktreeRemoval, listChanges, UNLISTED, worktreeOwner } from "./run-worktree.ts";
import { formatRunLabel, isTerminalSubagentStatus, type SubagentRunRecord } from "./runs.ts";
import { readPersistedRunRecord, subagentRunDir } from "./storage.ts";

const USAGE = "/clean-workspace <subagent name or run ID>";

export function registerWorkspaceCleanup(
	pi: ExtensionAPI,
	deps: {
		agentDir(): string;
		scope(): ParentScope | undefined;
		directory: Pick<RunDirectory, "find" | "list">;
	},
): void {
	pi.registerCommand("clean-workspace", {
		description: `Remove the worktrees of a finished subagent and its nested runs: ${USAGE}. Transcripts and Reports stay`,
		handler: async (args, ctx) => {
			const tell = (message: string, level: "info" | "warning" = "info") => ctx.ui.notify(message, level);
			const target = args.trim();
			if (!target) return tell(`Name the subagent: ${USAGE}`, "warning");
			const scope = deps.scope();
			const entry = scope && deps.directory.find(scope, target);
			if (!entry) return tell(`No subagent "${target}" in this session.`, "warning");
			const { record } = entry;
			const label = formatRunLabel(record);
			const agentDir = deps.agentDir();
			const runDirOf = (run: Readonly<SubagentRunRecord>) =>
				subagentRunDir(agentDir, run.parentSessionId, run.runId);
			const busy = (run: Readonly<SubagentRunRecord>): string | undefined => {
				const current =
					run === record
						? deps.directory.find(scope, run.runId)?.record
						: readPersistedRunRecord(agentDir, run.parentSessionId, run.runId);
				const name = formatRunLabel(run);
				if (!current || !isTerminalSubagentStatus(current.status)) {
					return `${name} is still ${current?.status ?? run.status}: stop it, or let it finish, before cleaning up its workspace.`;
				}
				const left = runProcessesLeft(runDirOf(run));
				return (
					left &&
					`processes of ${name} still run (process group ${left.group}): stop them, or wait for them to end, before cleaning up its workspace.`
				);
			};
			const running = busy(record);
			if (running) return tell(running, "warning");
			const runs = [...nestedRuns(agentDir, record), record];
			const treeBusy = () => {
				const current = deps.scope();
				if (current?.parentSessionId !== scope.parentSessionId || current?.sessionEpoch !== scope.sessionEpoch)
					return "The session changed.";
				for (const run of runs) {
					const working = busy(run);
					if (working) return working;
				}
			};
			const seen = new Set<string>();
			const worktrees = runs.flatMap((run) => {
				const workspace = runWorkspace(runDirOf(run), run.generation);
				if (!workspace || seen.has(workspace.root)) return [];
				seen.add(workspace.root);
				return [{ run, workspace, owner: worktreeOwner(workspace, agentDir, run.parentSessionId) }];
			});
			if (worktrees.length === 0) {
				return tell(`${label} has no worktree of its own: it worked in ${record.cwd}, which stays.`, "warning");
			}
			const inUse = (root: string) => {
				const occupant = deps.directory.list(scope).find(({ record: run }) => within(root, run.cwd))?.record;
				return occupant && `${root} is in use by ${formatRunLabel(occupant)}: let it finish, or stop it, first.`;
			};
			const blocked = treeBusy() ?? worktrees.map(({ workspace }) => inUse(workspace.root)).find(Boolean);
			if (blocked) return tell(blocked, "warning");

			const confirmed = new Map<string, string>();
			for (const { run, workspace, owner } of worktrees) {
				if (run.parentSessionId === record.parentSessionId || !existsSync(workspace.root)) continue;
				const removal = await inspectWorktreeRemoval(workspace, owner);
				if (!removal.restorable)
					confirmed.set(workspace.root, `${formatRunLabel(run)}: ${listChanges(removal.changes, UNLISTED)}`);
			}
			if (
				confirmed.size > 0 &&
				!(await ctx.ui.confirm("Remove changed nested workspaces?", [...confirmed.values()].join("\n")))
			) {
				return tell("Workspace cleanup cancelled.");
			}

			for (const { run, workspace, owner } of worktrees) {
				const name = formatRunLabel(run);
				const gone = !existsSync(workspace.root);
				try {
					const removal = await cleanWorktree(
						workspace,
						owner,
						() => treeBusy() ?? inUse(workspace.root),
						run.parentSessionId === record.parentSessionId || confirmed.has(workspace.root),
					);
					if (gone) {
						tell(
							`${workspace.root} was removed already; ${name} ${removal.restorable ? "can still be resumed, its worktree made again" : "can no longer be resumed"}.`,
						);
					} else {
						tell(
							removal.restorable
								? `Removed ${workspace.root}: it held no change since its baseline, so ${name} can still be resumed, its worktree made again.`
								: `Removed ${workspace.root} with its changes (${listChanges(removal.changes, UNLISTED)}); ${name} can no longer be resumed. Its transcript and Reports are kept.`,
						);
					}
				} catch (error) {
					return tell(
						`Could not remove ${workspace.root}: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				}
			}
		},
	});
}
