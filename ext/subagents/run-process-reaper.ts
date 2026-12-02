import { type ChildProcess, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PS_TIMEOUT_MS } from "../../daemon/processes.ts";
import { writeAtomicPrivateFile } from "./storage.ts";

const SAMPLE_MS = 1000;
const REAP_GRACE_MS = 250;
export const PROCESS_CLEANUP_UNCERTAIN = "Process cleanup is uncertain. Some processes may still run.";

type ProcessEntry = { pid: number; parent: number; group: number; start: string; zombie: boolean };

function processTable(): Promise<ProcessEntry[] | undefined> {
	return new Promise<ProcessEntry[] | undefined>((resolve) => {
		execFile(
			"/bin/ps",
			["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
			{ timeout: PS_TIMEOUT_MS, env: { LC_ALL: "C", TZ: "UTC" } },
			(error, stdout) => {
				if (error || !stdout.trim()) return resolve(undefined);
				const table: ProcessEntry[] = [];
				for (const line of stdout.trim().split("\n")) {
					const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/.exec(line);
					if (!match) return resolve(undefined);
					const [, pid, parent, group, state, start] = match;
					table.push({
						pid: Number(pid),
						parent: Number(parent),
						group: Number(group),
						start: start.trim(),
						zombie: state.startsWith("Z"),
					});
				}
				resolve(table);
			},
		);
	}).catch(() => undefined);
}

const kill = (target: number) => {
	try {
		process.kill(target, "SIGKILL");
	} catch {}
};

export function watchRunProcesses(child: ChildProcess, ownGroup = false) {
	const pid = child.pid;
	if (pid === undefined) return undefined;
	const root = pid;
	const rootRunning = () => child.exitCode === null && child.signalCode === null;
	let known = new Map<number, string>();
	let uncertain = false;
	let pending: ReturnType<typeof sample> | undefined;

	async function sample() {
		const table = await processTable();
		if (!table) {
			uncertain = true;
			return undefined;
		}
		const leader = table.find((entry) => entry.pid === root);
		const ownedLeader = leader?.parent === process.pid && rootRunning();
		const ownedGroup = ownGroup && (!leader || ownedLeader || known.get(root) === leader.start);
		const byParent = new Map<number, ProcessEntry[]>();
		const owned = new Map<number, ProcessEntry>();
		for (const entry of table) {
			if (entry.pid <= 1 || entry.pid === process.pid) continue;
			const siblings = byParent.get(entry.parent);
			if (siblings) siblings.push(entry);
			else byParent.set(entry.parent, [entry]);
			if (
				(entry.pid === root && ownedLeader) ||
				(ownedGroup && entry.group === root) ||
				known.get(entry.pid) === entry.start
			) {
				owned.set(entry.pid, entry);
			}
		}
		for (const { pid } of owned.values()) {
			for (const entry of byParent.get(pid) ?? []) owned.set(entry.pid, entry);
		}
		known = new Map(Array.from(owned, ([pid, entry]) => [pid, entry.start]));
		return { table, owned };
	}

	const capture = () => {
		pending ??= sample().finally(() => {
			pending = undefined;
		});
		return pending;
	};
	const timer = setInterval(() => void capture(), SAMPLE_MS).unref();
	void capture();
	return {
		async capture() {
			await pending;
			await capture();
		},
		async reap(includeRoot = false): Promise<boolean> {
			clearInterval(timer);
			await pending;
			let deadline: number | undefined;
			for (;;) {
				const snapshot = await capture();
				if (!snapshot) {
					if (includeRoot && rootRunning()) {
						if (ownGroup) kill(-root);
						child.kill("SIGKILL");
					}
					return false;
				}
				const { table, owned } = snapshot;
				const targets = [...owned.values()].filter(({ pid, zombie }) => !zombie && (includeRoot || pid !== root));
				if (!targets.length) return !uncertain;
				if (deadline !== undefined && Date.now() >= deadline) return false;
				const pids = new Set(targets.map(({ pid }) => pid));
				const groups = new Set(targets.map(({ group }) => group).filter((group) => group > 1));
				for (const { pid, group, zombie } of table) {
					if (!zombie && !pids.has(pid)) groups.delete(group);
				}
				for (const group of groups) kill(-group);
				for (const { pid, group } of targets) if (!groups.has(group)) kill(pid);
				deadline ??= Date.now() + REAP_GRACE_MS;
				await delay(20);
			}
		},
	};
}

const uncertaintyPath = (runDir: string, generation: number) => join(runDir, `process-cleanup-uncertain-${generation}`);

export function noteProcessCleanupUncertain(runDir: string, generation: number): void {
	writeAtomicPrivateFile(uncertaintyPath(runDir, generation), "");
}

export const processCleanupUncertain = (runDir: string, generation: number): boolean =>
	existsSync(uncertaintyPath(runDir, generation));
