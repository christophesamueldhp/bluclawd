import { readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HELD_REQUEST_TIMEOUT_MS } from "./ipc/protocol.ts";
import { checkPiInstall, isPiInstall, type PiInstall } from "./pi-install.ts";
import { signalUnlessExited } from "./processes.ts";
import { runMachMarker } from "./run-members.ts";

/**
 * What an orchestrator gives the daemon to start a run's host with. The environment is the orchestrator's, which the
 * run's pi gets, and travels in memory only, never to disk.
 */
export interface RunHostLaunch {
	runDir: string;
	env: Record<string, string>;
	pi?: PiInstall;
	/**
	 * For a run with a shell, the processes its commands started, which the daemon finds by the run's marker
	 * (daemon/run-members.ts), may have left the host's group, and its slot is held until they end too.
	 */
	contained?: boolean;
	/** The tmux session of agent view's server to start the host in, for a run in a pane (ADR-0013); else detached. */
	pane?: string;
	recovery?: { generation: number; args: string[]; parentPane?: string };
}

export interface SlotClaim {
	granted: boolean;
	claimed?: true;
	active: number;
	capacity: number;
}

const CODE_INJECTION_ENV = ["NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"];

export function hostSafeEnv<T extends string | undefined>(env: Record<string, T>): Record<string, T> {
	return Object.fromEntries(
		Object.entries(env).filter(([key]) => !CODE_INJECTION_ENV.includes(key) && key !== "PI_PACKAGE_ROOT"),
	);
}

export const runPaneSession = (runId: string, generation: number) => `${runId}-${generation}`;
export const runQueueKey = (runId: string, generation: number) => `${runId}/${generation}`;
const RUN_PANE = /^sub_[\w-]+-\d+$/;

export const RUN_CLAIM_WAIT_MS = HELD_REQUEST_TIMEOUT_MS - 5_000;
const LAUNCH_LEASE_MS = 60_000;
const UNCLAIMED_MS = 2 * RUN_CLAIM_WAIT_MS;
const CHECK_MS = 200;
const DELETE_GRACE_MS = 5_000;
const DEFAULT_CAPACITY = 20;

export function userMaxActiveRuns(agentDir: string, warn?: (message: string) => void): number | undefined {
	let max: unknown;
	try {
		max = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))?.subagents?.maxActive;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? DEFAULT_CAPACITY : undefined;
	}
	if (typeof max === "number" && Number.isSafeInteger(max) && max > 0) return max;
	if (max !== undefined) warn?.(`subagents.maxActive must be a positive integer; using ${DEFAULT_CAPACITY}.`);
	return DEFAULT_CAPACITY;
}

export interface RunQueueDeps {
	now: () => number;
	wait?: (ms: number) => Promise<void>;
	spawn: (launch: RunHostLaunch) => number;
	running: (pid: number) => boolean;
	groupPresent?: (pid: number) => boolean;
	signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
	sweepStragglers: (pid: number, marker: string) => "sweeping" | "swept";
	capacity: () => number | undefined;
	store?: { load(): ActiveRun[]; save(runs: ActiveRun[]): void };
}

export interface ActiveRun {
	run: string;
	parent: string;
	pid: number;
	contained?: boolean;
	slot?: "waiting" | "waking";
	pi?: PiInstall;
}

interface Entry {
	parent: string;
	parentRun?: string;
	pi?: PiInstall;
	state: "queued" | "granted" | "active" | NonNullable<ActiveRun["slot"]>;
	answer?: (granted: boolean) => void;
	claimedAt: number;
	grantedAt?: number;
	pid?: number;
	contained?: boolean;
	pane?: { name: string; env?: Record<string, string> };
}

const RUN_KEY = /^(sub_[\w-]+)\/\d+$/;

function signalHost(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
	// SIGTERM lets the host settle its run before SIGKILL ends whatever remains in its group.
	signalUnlessExited(signal === "SIGKILL" ? -pid : pid, signal);
}

const markerOf = (run: string, contained: boolean | undefined) => {
	const runId = RUN_KEY.exec(run)?.[1];
	return contained && runId ? runMachMarker(runId) : undefined;
};

function invalidLaunch(run: string, host: RunHostLaunch): string | undefined {
	if (host?.contained && !RUN_KEY.test(run))
		return "its key, which names its processes, is not a run's and a generation's";
	if (typeof host?.runDir !== "string" || !isAbsolute(host.runDir)) return "its directory is not an absolute path";
	if (host.pi !== undefined && !isPiInstall(host.pi)) return "its pi installation is invalid";
	if (host.pane !== undefined && !(typeof host.pane === "string" && RUN_PANE.test(host.pane))) {
		return "its pane is not named as a run's";
	}
	const { recovery } = host;
	if (recovery !== undefined) {
		const runId = basename(host.runDir);
		if (
			!recovery ||
			!RUN_KEY.test(run) ||
			!Number.isSafeInteger(recovery.generation) ||
			run !== runQueueKey(runId, recovery.generation) ||
			!Array.isArray(recovery.args) ||
			recovery.args.some((arg) => typeof arg !== "string") ||
			(recovery.parentPane === undefined
				? host.pane !== undefined
				: typeof recovery.parentPane !== "string" || host.pane !== runPaneSession(runId, recovery.generation))
		) {
			return "its queued generation does not match the requested host";
		}
	}
	const { env } = host;
	if (typeof env !== "object" || env === null || Object.values(env).some((value) => typeof value !== "string")) {
		return "its environment is not a set of strings";
	}
	return undefined;
}

function saveForNextDaemon(store: RunQueueDeps["store"], runs: ActiveRun[]): boolean {
	try {
		store?.save(runs);
		return true;
	} catch {
		return false;
	}
}

export class RunQueue {
	private readonly entriesInClaimOrder = new Map<string, Entry>();
	private readonly served = new Map<string, number>();
	private readonly deleting = new Set<string>();
	private sequence = 0;
	private capacity: number;
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly deps: RunQueueDeps;

	constructor(deps: RunQueueDeps) {
		this.deps = deps;
		this.capacity = deps.capacity() ?? DEFAULT_CAPACITY;
		for (const { run, parent, pid, contained, slot, pi } of deps.store?.load() ?? []) {
			if (!this.holdsSlot(pid, markerOf(run, contained))) continue;
			this.entriesInClaimOrder.set(run, {
				parent,
				state: slot === "waiting" || slot === "waking" ? slot : "active",
				claimedAt: deps.now(),
				pid,
				contained,
				...(isPiInstall(pi) && { pi }),
			});
		}
		if (this.entriesInClaimOrder.size > 0) this.schedule();
		this.save();
	}

	private holdsSlot(pid: number, marker: string | undefined): boolean {
		if (this.deps.running(pid)) return true;
		return marker !== undefined && this.deps.sweepStragglers(pid, marker) === "sweeping";
	}

	private save(): void {
		const active = [...this.entriesInClaimOrder].flatMap(
			([run, { parent, state, pid, contained, pi }]): ActiveRun[] => {
				if (pid === undefined) return [];
				const slot = state === "waiting" || state === "waking" ? state : undefined;
				return [
					{ run, parent, pid, ...(contained ? { contained } : {}), ...(slot ? { slot } : {}), ...(pi && { pi }) },
				];
			},
		);
		saveForNextDaemon(this.deps.store, active);
	}

	private rootSession(parent: string, parentRun: string | undefined): string {
		const root = (parentRun && this.entriesInClaimOrder.get(parentRun)?.parent) || parent;
		if (this.deleting.has(root)) throw new Error("The orchestrator's session is being deleted.");
		return root;
	}

	claim(run: string, parent: string, parentRun?: string): Promise<boolean> {
		const root = this.rootSession(parent, parentRun);
		this.capacity = this.deps.capacity() ?? this.capacity;
		const now = this.deps.now();
		let entry = this.entriesInClaimOrder.get(run);
		if (!entry) {
			entry = { parent: root, parentRun, state: "queued", claimedAt: now };
			this.entriesInClaimOrder.set(run, entry);
		}
		entry.claimedAt = now;
		if (entry.state !== "queued") return Promise.resolve(true);
		return this.waitForSlot(entry);
	}

	private waitForSlot(entry: Entry): Promise<boolean> {
		entry.answer?.(false);
		return new Promise((resolve) => {
			const timer = setTimeout(() => answer(false), RUN_CLAIM_WAIT_MS);
			const answer = (granted: boolean) => {
				clearTimeout(timer);
				if (entry.answer === answer) entry.answer = undefined;
				resolve(granted);
			};
			entry.answer = answer;
			if (entry.state === "waking") this.check();
			else this.schedule();
		});
	}

	claimNow(run: string, parent: string, parentRun?: string): SlotClaim {
		this.capacity = this.deps.capacity() ?? this.capacity;
		this.check();
		const active = this.slotsHeld();
		if (this.entriesInClaimOrder.has(run)) return { granted: false, claimed: true, active, capacity: this.capacity };
		if (active >= this.capacity) return { granted: false, active, capacity: this.capacity };
		const now = this.deps.now();
		const root = this.rootSession(parent, parentRun);
		this.entriesInClaimOrder.set(run, { parent: root, parentRun, state: "granted", claimedAt: now, grantedAt: now });
		this.served.set(root, ++this.sequence);
		this.schedule();
		return { granted: true, active: active + 1, capacity: this.capacity };
	}

	launch(run: string, host: RunHostLaunch): number {
		const entry = this.entriesInClaimOrder.get(run);
		if (entry?.pid !== undefined) return entry.pid;
		if (entry?.state !== "granted") throw new Error(`run ${run} was not granted a slot`);
		const invalid = invalidLaunch(run, host);
		if (invalid) throw new Error(`run ${run} was not launched: ${invalid}`);
		if (entry.parentRun !== undefined && host.pi !== undefined) {
			throw new Error("a nested run cannot name a pi installation");
		}
		const requested = entry.parentRun === undefined ? host.pi : this.entriesInClaimOrder.get(entry.parentRun)?.pi;
		if (requested !== undefined) {
			const checked = checkPiInstall(requested);
			if (!checked.ok) {
				throw new Error(
					checked.kind === "missing" ? `not a pi coding-agent package at ${requested.root}` : checked.reason,
				);
			}
			const pi = checked.install;
			entry.pi = { root: pi.root, version: pi.version };
		}
		if (host.pane) entry.pane = { name: host.pane, env: hostSafeEnv(host.env) };
		try {
			entry.pid = this.deps.spawn({ ...host, pi: entry.pi });
		} catch (error) {
			this.entriesInClaimOrder.delete(run);
			this.schedule();
			throw error;
		}
		entry.state = "active";
		entry.contained = host.contained === true;
		this.save();
		return entry.pid;
	}

	takePaneEnv(pane: string): Record<string, string> | undefined {
		for (const entry of this.entriesInClaimOrder.values()) {
			if (entry.pane?.name !== pane || !entry.pane.env) continue;
			const { env } = entry.pane;
			entry.pane.env = undefined;
			return env;
		}
		return undefined;
	}

	release(run: string): void {
		const entry = this.entriesInClaimOrder.get(run);
		if (!entry || entry.pid !== undefined) return;
		this.entriesInClaimOrder.delete(run);
		entry.answer?.(false);
		this.schedule();
	}

	suspend(run: string): void {
		const entry = this.entriesInClaimOrder.get(run);
		if (!entry || entry.pid === undefined) throw new Error(`run ${run} has no host`);
		entry.answer?.(false);
		if (entry.state === "waiting") return;
		entry.state = "waiting";
		this.save();
		this.schedule();
	}

	wake(run: string): Promise<boolean> {
		const entry = this.entriesInClaimOrder.get(run);
		if (!entry || entry.pid === undefined) throw new Error(`run ${run} has no host`);
		if (this.deleting.has(entry.parent)) return Promise.resolve(false);
		if (entry.state === "active") return Promise.resolve(true);
		if (entry.state !== "waking") {
			entry.state = "waking";
			this.save();
		}
		this.capacity = this.deps.capacity() ?? this.capacity;
		return this.waitForSlot(entry);
	}

	async stopSession(sessionId: string, finish: () => void): Promise<void> {
		if (this.deleting.has(sessionId)) throw new Error("The session is already being deleted.");
		this.deleting.add(sessionId);
		try {
			const signal = this.deps.signal ?? signalHost;
			const present = this.deps.groupPresent ?? this.deps.running;
			const deadline = this.deps.now() + DELETE_GRACE_MS;
			const hosts: number[] = [];
			for (const [run, entry] of this.entriesInClaimOrder) {
				if (entry.parent !== sessionId) continue;
				entry.answer?.(false);
				if (entry.pid === undefined) this.entriesInClaimOrder.delete(run);
				else hosts.push(entry.pid);
			}
			let remaining = hosts.filter(present);
			for (const pid of remaining) signal(pid, "SIGTERM");
			this.schedule();
			remaining = remaining.filter(present);
			const wait = this.deps.wait ?? delay;
			for (let left = deadline - this.deps.now(); remaining.length && left > 0; left = deadline - this.deps.now()) {
				await wait(Math.min(left, CHECK_MS));
				remaining = remaining.filter(present);
			}
			for (const pid of remaining) signal(pid, "SIGKILL");
			finish();
		} finally {
			this.deleting.delete(sessionId);
		}
	}

	check(): void {
		const now = this.deps.now();
		let freed = false;
		for (const [run, entry] of this.entriesInClaimOrder) {
			if (this.deleting.has(entry.parent)) continue;
			const ended =
				entry.pid !== undefined
					? !this.holdsSlot(entry.pid, markerOf(run, entry.contained))
					: entry.state === "granted"
						? now - (entry.grantedAt ?? now) > LAUNCH_LEASE_MS
						: !entry.answer && now - entry.claimedAt > UNCLAIMED_MS;
			if (!ended) continue;
			this.entriesInClaimOrder.delete(run);
			entry.answer?.(false);
			freed ||= entry.pid !== undefined;
		}
		if (freed) this.save();
		this.schedule();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private slotsHeld(): number {
		return [...this.entriesInClaimOrder.values()].filter(({ state }) => state === "active" || state === "granted")
			.length;
	}

	private schedule(): void {
		let held = this.slotsHeld();
		let woke = false;
		while (held < this.capacity) {
			const next = this.next();
			if (!next) break;
			if (next.state === "waking") {
				next.state = "active";
				woke = true;
			} else {
				next.state = "granted";
				next.grantedAt = this.deps.now();
			}
			this.served.set(next.parent, ++this.sequence);
			next.answer?.(true);
			held++;
		}
		if (woke) this.save();
		if (this.entriesInClaimOrder.size === 0) this.stop();
		else if (!this.timer) {
			this.timer = setInterval(() => this.check(), CHECK_MS);
			this.timer.unref();
		}
	}

	private next(): Entry | undefined {
		let best: Entry | undefined;
		let waking: Entry | undefined;
		const servedAt = (entry: Entry) => this.served.get(entry.parent) ?? 0;
		for (const entry of this.entriesInClaimOrder.values()) {
			if (this.deleting.has(entry.parent)) continue;
			if (entry.state === "waking" && (!waking || servedAt(entry) < servedAt(waking))) waking = entry;
			if (entry.state === "queued" && entry.answer && (!best || servedAt(entry) < servedAt(best))) best = entry;
		}
		return waking ?? best;
	}
}
