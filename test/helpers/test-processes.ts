import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { processAlive, processStarted } from "../../daemon/processes.ts";
import { Tmux } from "../../daemon/tmux.ts";
import { readinessMs } from "./heartbeats.ts";

export function sigkillIfAlive(pid: number): boolean {
	try {
		process.kill(pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
}

export function killAll(pids: number[]): void {
	for (const pid of pids) sigkillIfAlive(pid);
}

export const isZombie = (stat: string): boolean => stat.startsWith("Z");

const psEnvWithoutBase = () => ({ PATH: process.env.PATH });
const PS_LISTING_MAX_BYTES = 256 * 1024 * 1024;
const RELIST_PAUSE_MS = 100;

type Listed = { pid: number; group: number; named: boolean };

function processes(paths: string[]): Listed[] {
	const listed = spawnSync("ps", ["axeww", "-o", "pid=,pgid=,stat=,command="], {
		encoding: "utf8",
		env: psEnvWithoutBase(),
		maxBuffer: PS_LISTING_MAX_BYTES,
	});
	if (listed.status !== 0) throw new Error(`ps failed: ${listed.error ?? listed.stderr}`);
	return listed.stdout.split("\n").flatMap((line) => {
		const [pid, group, stat] = line.trim().split(/\s+/, 3);
		if (!stat || isZombie(stat)) return [];
		return [{ pid: Number(pid), group: Number(group), named: paths.some((path) => line.includes(path)) }];
	});
}

function dropEmptiedGroups(ours: Set<number>, listed: Listed[]): void {
	for (const group of ours) if (!listed.some((entry) => entry.group === group)) ours.delete(group);
}

export async function endLeftovers(base: string, groups: number[] = []): Promise<void> {
	const ours = new Set(groups);
	const paths = [base, join(realpathSync(dirname(base)), basename(base))];
	const deadline = Date.now() + readinessMs;
	for (;;) {
		const listed = processes(paths);
		const byPid = new Map(listed.map((entry) => [entry.pid, entry]));
		const testRunGroup = byPid.get(process.pid)?.group;
		if (testRunGroup === undefined)
			throw new Error(`ps did not list this process (${process.pid}): its group is unknown`);
		dropEmptiedGroups(ours, listed);
		const ledByUnnamedProcess = (group: number) => byPid.get(group)?.named === false;
		for (const { group, named } of listed) {
			if (!named || group <= 1 || group === testRunGroup) continue;
			if (!ledByUnnamedProcess(group)) ours.add(group);
		}
		const left = listed.filter(({ pid, group, named }) => pid !== process.pid && (named || ours.has(group)));
		if (left.length === 0) return;
		const pids = left.map(({ pid }) => pid);
		if (Date.now() > deadline) {
			const survivors = spawnSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], { encoding: "utf8" });
			throw new Error(`still running ${readinessMs}ms into the teardown of ${base}:\n${survivors.stdout}`);
		}
		killAll(pids);
		await new Promise((resolve) => setTimeout(resolve, RELIST_PAUSE_MS));
	}
}

const OWNER_FILE = "test-owner";
const TEST_DIR = /^bc-(real|eval)-[A-Za-z0-9]{6}$/;

export function createTestDir(kind: "real" | "eval"): string {
	const started = processStarted(process.pid);
	if (started === undefined) throw new Error("cannot record the test process's start time");
	const base = mkdtempSync(join(tmpdir(), `bc-${kind}-`));
	writeFileSync(join(base, OWNER_FILE), `${process.pid}\n${started}\n`, { flag: "wx" });
	return base;
}

export function keepTestDir(base: string): void {
	rmSync(join(base, OWNER_FILE), { force: true });
}

function deadOwner(base: string): boolean {
	const dir = lstatSync(base, { throwIfNoEntry: false });
	if (!dir?.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) return false;
	const file = join(base, OWNER_FILE);
	if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
	let record: string;
	try {
		record = readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
	const owner = /^([1-9][0-9]*)\n([^\r\n]+)\n$/.exec(record);
	if (!owner) return false;
	const pid = Number(owner[1]);
	if (pid > 0x7fffffff || pid === process.pid) return false;
	if (!processAlive(pid)) return true;
	const started = processStarted(pid);
	return started !== undefined && started !== owner[2];
}

export function stopPrivateTmux(base: string): number[] {
	const groups: number[] = [];
	for (const socket of [new Tmux(join(base, "s")).socket, join(base, "t.sock")]) {
		if (!lstatSync(dirname(socket), { throwIfNoEntry: false })?.isDirectory()) continue;
		if (!lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) continue;
		const listed = spawnSync("tmux", ["-S", socket, "list-panes", "-a", "-F", "#{pane_pid}"], {
			encoding: "utf8",
			timeout: readinessMs,
		});
		if (listed.error) throw listed.error;
		const pids = (listed.stdout ?? "")
			.split(/\s+/)
			.map(Number)
			.filter((pid) => pid > 1);
		killAll(pids);
		groups.push(...pids);
		const stopped = spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore", timeout: readinessMs });
		if (stopped.error) throw stopped.error;
	}
	return groups;
}

export async function reapTestDirs(): Promise<void> {
	const root = tmpdir();
	for (const name of readdirSync(root)) {
		if (!TEST_DIR.test(name)) continue;
		const base = join(root, name);
		if (!deadOwner(base)) continue;
		const groups = stopPrivateTmux(base);
		await endLeftovers(base, groups);
		rmSync(base, { recursive: true, force: true, maxRetries: 10 });
	}
}
