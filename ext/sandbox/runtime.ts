import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { namesCredential } from "../_shared/credential-env.ts";
import { sharedRef } from "../_shared/global-state.ts";
import type { BackgroundExec } from "../background-bash/background-bash.ts";
import {
	agentDirs,
	checkRuntimeConfig,
	linuxGlobRefusal,
	swappableLinks,
	type UncheckedRuntimeConfig,
} from "./config.ts";
import type { createConfinement } from "./confinement.ts";
import { reapDescendantsOfSimpleCommand } from "./reaper.ts";

export type Exec = BackgroundExec;

export type AskNetwork = (request: { host: string; port: number | undefined }) => Promise<boolean>;

export interface SandboxEngine {
	isSupportedPlatform(): boolean;
	checkDependencies(): { errors: string[]; warnings: string[] };
	/**
	 * On Linux, whether `srt` finds the `apply-seccomp` binary that blocks Unix sockets. Without it `srt` leaves them all
	 * open and only warns.
	 */
	canBlockUnixSockets(seccomp: SandboxRuntimeConfig["seccomp"]): Promise<boolean>;
	initialize(config: SandboxRuntimeConfig, ask: AskNetwork, enableLogMonitor: boolean): Promise<void>;
	updateConfig(config: SandboxRuntimeConfig): void;
	getLinuxGlobPatternWarnings(): string[];
	wrapWithSandbox(
		command: string,
		binShell: string | undefined,
		customConfig: Partial<SandboxRuntimeConfig> | undefined,
		signal: AbortSignal | undefined,
		options: { commandId: string; commandText: string },
	): Promise<string>;
	annotateStderrWithSandboxFailures(commandId: string, stderr: string): string;
	cleanupAfterCommand(): void;
	reset(): Promise<void>;
}

export type SandboxStatus =
	| { kind: "off" }
	| { kind: "ready"; filesystemDisabled?: true }
	| { kind: "unavailable"; reason: string; policyInvalid?: true };

type ActiveConfinement = Pick<
	ReturnType<typeof createConfinement>,
	"checkPath" | "profile" | "commandEnv" | "commandFilesystem" | "releasedEnv"
>;

const state = sharedRef<{
	status: SandboxStatus;
	engine?: SandboxEngine;
	confinement?: ActiveConfinement;
	initialized: boolean;
	bashWrapLoaded: boolean;
	ask: AskNetwork;
	queue: Promise<unknown>;
	commandPolicy?: {
		config: SandboxRuntimeConfig;
		platform: NodeJS.Platform;
	};
}>("sandbox", {
	status: { kind: "off" },
	initialized: false,
	bashWrapLoaded: false,
	ask: async () => false,
	queue: Promise.resolve(),
});

function serialized<T>(task: () => Promise<T>): Promise<T> {
	const run = state.get().queue.then(task);
	state.set({ ...state.get(), queue: run.catch(() => undefined) });
	return run;
}

const LINUX_HINT =
	"install bubblewrap, socat and ripgrep (apt install bubblewrap socat ripgrep); on Ubuntu 24.04+ also allow unprivileged user namespaces, see the README";

const NO_UNIX_SOCKET_FILTER =
	"Unix sockets cannot be blocked: the sandbox runtime's apply-seccomp binary was not found; " +
	"reinstall bluclawd, or set sandbox.seccomp.applyPath to a working apply-seccomp";

const ALL_UNIX_SOCKETS_OPEN_OWN =
	"on Linux, sandbox.network.allowAllUnixSockets lets commands connect to bluclawd's own sockets: " +
	"hiding the server directory keeps them out only when it exists before a command starts, " +
	"and sandbox.filesystem.disabled drops that too; set allowAllUnixSockets to false";

function swappableAgentDirLinks(links: string[], realAgentDir: string): string {
	return (
		`on Linux a command could swap ${links.join(" or ")}, a symlink on the way to pi's agent directory, for a directory of its own, ` +
		`since commands may write where it lies; replace the symlink with the directory it points to, or set PI_CODING_AGENT_DIR=${realAgentDir}`
	);
}

const allowedHosts = sharedRef<Set<string>>("sandbox-allowed-hosts", new Set());

export function noteHostAllowed(target: string): void {
	allowedHosts.get().add(target);
}

export function hostAllowed(target: string): boolean {
	return allowedHosts.get().has(target);
}

export function forgetAllowedHosts(): void {
	allowedHosts.get().clear();
}

export function sandboxStatus(): SandboxStatus {
	return state.get().status;
}

export function integrationWriteRefusal(path?: string): string | undefined {
	const { status, confinement } = state.get();
	if (status.kind === "off") return undefined;
	if (status.kind === "unavailable") return `the sandbox cannot run: ${status.reason}`;
	if (status.filesystemDisabled) return undefined;
	if (!confinement) return "the sandbox policy is unavailable";
	if (confinement.profile === "read-only") return "the read-only profile does not allow Integration";
	return path === undefined ? undefined : confinement.checkPath("write", path);
}

function setStatus(status: SandboxStatus): SandboxStatus {
	state.set({ ...state.get(), status });
	return status;
}

export function setSandboxEngine(engine: SandboxEngine | undefined): void {
	state.set({ ...state.get(), engine });
}

async function engine(): Promise<SandboxEngine> {
	const current = state.get().engine;
	if (current) return current;
	const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
	// The lookup `srt` makes when it wraps a command; its package has no export map.
	const { getApplySeccompBinaryPathAsync } = await import(
		"@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js"
	);
	const loaded: SandboxEngine = {
		...SandboxManager,
		// `srt` takes any non-empty `argv0` as a binary compiled into its caller.
		canBlockUnixSockets: async (seccomp) =>
			Boolean(seccomp?.argv0) || (await getApplySeccompBinaryPathAsync(seccomp?.applyPath)) !== null,
	};
	setSandboxEngine(loaded);
	return loaded;
}

export function markSandboxUnavailable(reason: string): SandboxStatus {
	return setStatus({ kind: "unavailable", reason });
}

export function startSandbox(
	config: UncheckedRuntimeConfig,
	ask: AskNetwork,
	platform: NodeJS.Platform = process.platform,
	agentDirSpellings: string[] = agentDirs(),
): Promise<SandboxStatus> {
	return serialized(() => start(config, ask, platform, agentDirSpellings));
}

export function startConfinement(confinement: ActiveConfinement & { config: UncheckedRuntimeConfig }, ask: AskNetwork) {
	return serialized(() => start(confinement.config, ask, process.platform, agentDirs(), confinement));
}

function refusedEvenForRunningSandbox(
	config: SandboxRuntimeConfig,
	platform: NodeJS.Platform,
	agentDirSpellings: string[],
): string | undefined {
	if (platform !== "linux") return undefined;
	if (config.network.allowAllUnixSockets === true) return ALL_UNIX_SOCKETS_OPEN_OWN;
	const allowWrite = config.filesystem.allowWrite.map((entry) => (typeof entry === "string" ? entry : entry.path));
	const links = swappableLinks(agentDirSpellings, allowWrite);
	return links.length > 0 ? swappableAgentDirLinks(links, agentDirSpellings.at(-1) ?? "") : undefined;
}

async function start(
	config: UncheckedRuntimeConfig,
	ask: AskNetwork,
	platform: NodeJS.Platform,
	agentDirSpellings: string[],
	confinement?: ActiveConfinement,
): Promise<SandboxStatus> {
	// `srt` keeps the callback it gets at initialize, so it gets one that follows the latest session's.
	state.set({ ...state.get(), ask });
	try {
		const checked = await checkRuntimeConfig(config).catch((error: unknown) =>
			error instanceof Error ? error.message : String(error),
		);
		if (typeof checked === "string") return setStatus({ kind: "unavailable", reason: checked, policyInvalid: true });
		if (platform === "win32") {
			return markSandboxUnavailable("the sandbox needs macOS, Linux or WSL2; on Windows run pi in WSL2");
		}
		checked.credentials = {
			...checked.credentials,
			envVars: [
				...(checked.credentials?.envVars ?? []).filter(({ name }) => name !== "EXA_API_KEY"),
				{ name: "EXA_API_KEY", mode: "deny" },
			],
		};
		const refusal = refusedEvenForRunningSandbox(checked, platform, agentDirSpellings);
		if (refusal) return markSandboxUnavailable(refusal);
		const sandbox = await engine();
		const unixSocketsOpen = async () => platform === "linux" && !(await sandbox.canBlockUnixSockets(checked.seccomp));
		if (state.get().initialized) {
			if (await unixSocketsOpen()) return markSandboxUnavailable(NO_UNIX_SOCKET_FILTER);
			sandbox.updateConfig(checked);
		} else {
			if (!sandbox.isSupportedPlatform()) return markSandboxUnavailable(`the sandbox does not support ${platform}`);
			const { errors } = sandbox.checkDependencies();
			if (errors.length > 0) {
				return markSandboxUnavailable(
					platform === "linux" ? `${errors.join("; ")}: ${LINUX_HINT}` : errors.join("; "),
				);
			}
			if (await unixSocketsOpen()) return markSandboxUnavailable(NO_UNIX_SOCKET_FILTER);
			await sandbox.initialize(checked, (request) => state.get().ask(request), true);
			state.set({ ...state.get(), initialized: true });
		}
		const globRefusal = linuxGlobRefusal(sandbox.getLinuxGlobPatternWarnings());
		if (globRefusal) return markSandboxUnavailable(globRefusal);
		state.set({ ...state.get(), confinement, commandPolicy: { config: checked, platform } });
		return setStatus(checked.filesystem.disabled ? { kind: "ready", filesystemDisabled: true } : { kind: "ready" });
	} catch (error) {
		return markSandboxUnavailable(error instanceof Error ? error.message : String(error));
	}
}

export function sandboxWraps(): boolean {
	return state.get().bashWrapLoaded;
}

export function resetBashWrapOnLoad(): void {
	state.set({ ...state.get(), bashWrapLoaded: false });
}

export function stopSandbox(): Promise<void> {
	return serialized(async () => {
		const { initialized, engine: sandbox } = state.get();
		state.set({
			...state.get(),
			status: { kind: "off" },
			initialized: false,
			confinement: undefined,
			commandPolicy: undefined,
		});
		if (initialized && sandbox) await sandbox.reset();
	});
}

const HELPER_SHELL = "/bin/sh";
const quoteArgument = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`;

function withCommandEnv(command: string, confinement: ActiveConfinement | undefined): string {
	const entries = Object.entries(confinement?.commandEnv ?? {});
	if (entries.length === 0) return command;
	return `export ${entries.map(([key, value]) => `${key}=${quoteArgument(value)}`).join(" ")}\n${command}`;
}

function commandConfig(signal?: AbortSignal, env?: NodeJS.ProcessEnv): Partial<SandboxRuntimeConfig> | undefined {
	const { commandPolicy, confinement } = state.get();
	if (!commandPolicy) return undefined;
	const { config, platform } = commandPolicy;
	const override: Partial<SandboxRuntimeConfig> = {};
	const filesystem = confinement?.commandFilesystem(config.filesystem, platform, signal);
	if (filesystem && filesystem !== config.filesystem) override.filesystem = filesystem;
	if (env) {
		const configured = config.credentials?.envVars ?? [];
		const maskedNames = configured.filter(({ mode }) => mode === "mask").map(({ name }) => name);
		const denied = new Set(
			[...Object.keys(env), ...maskedNames].filter(
				(name) => namesCredential(name) && !confinement?.releasedEnv.has(name),
			),
		);
		if (denied.size > 0) {
			override.credentials = {
				...config.credentials,
				envVars: [
					...configured.filter(({ name }) => !denied.has(name)),
					...Array.from(denied, (name) => ({ name, mode: "deny" as const })),
				],
			};
		}
	}
	return Object.keys(override).length > 0 ? override : undefined;
}

export async function runSandboxCommand(
	argv: readonly [string, ...string[]],
	cwd: string,
	input?: string,
	options: { signal?: AbortSignal; onLine?: (line: string) => boolean } = {},
): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
	const { status, engine: sandbox, confinement } = state.get();
	if (status.kind !== "ready" || !sandbox) {
		const reason = status.kind === "unavailable" ? status.reason : "it has not started";
		throw new Error(`Sandbox cannot run: ${reason}.`);
	}
	const { HOME, PATH, TMPDIR } = process.env;
	try {
		return await spawnSandboxCommand(argv, cwd, input, options, {
			env: { HOME, PATH, TMPDIR, LC_ALL: "C" },
			wrap: (command, commandId) =>
				sandbox.wrapWithSandbox(
					withCommandEnv(command, confinement),
					HELPER_SHELL,
					commandConfig(options.signal),
					options.signal,
					{ commandId, commandText: command },
				),
			annotate: (id, stderr) => sandbox.annotateStderrWithSandboxFailures(id, stderr),
		});
	} finally {
		sandbox.cleanupAfterCommand();
	}
}

export async function runLocalCommand(
	argv: readonly [string, ...string[]],
	cwd: string,
	input?: string,
	options: { signal?: AbortSignal; onLine?: (line: string) => boolean } = {},
): ReturnType<typeof runSandboxCommand> {
	try {
		return await spawnCommand(argv, cwd, input, options, process.env);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { exitCode: 127, stdout: Buffer.alloc(0), stderr: error.message };
		}
		throw error;
	}
}

export async function spawnSandboxCommand(
	argv: readonly [string, ...string[]],
	cwd: string,
	input: string | undefined,
	options: { signal?: AbortSignal; onLine?: (line: string) => boolean },
	{
		env,
		wrap,
		annotate,
	}: {
		env: NodeJS.ProcessEnv;
		wrap(command: string, commandId: string): Promise<string>;
		annotate(commandId: string, stderr: string): string;
	},
): ReturnType<typeof runSandboxCommand> {
	const command = `exec ${argv.map(quoteArgument).join(" ")}`;
	const commandId = randomUUID();
	options.signal?.throwIfAborted();
	const wrapped = await wrap(command, commandId);
	const result = await spawnCommand([HELPER_SHELL, "-c", wrapped], cwd, input, options, env);
	return { ...result, stderr: annotate(commandId, result.stderr).trim() };
}

function spawnCommand(
	[file, ...args]: readonly [string, ...string[]],
	cwd: string,
	input: string | undefined,
	{ signal, onLine }: { signal?: AbortSignal; onLine?: (line: string) => boolean },
	env: NodeJS.ProcessEnv,
): ReturnType<typeof runSandboxCommand> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { cwd, env, signal });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let stopped = false;
		let failure: Error | undefined;
		const lines = onLine && createInterface({ input: child.stdout, crlfDelay: Infinity });
		if (lines && onLine) {
			lines.on("line", (line) => {
				if (!stopped && !onLine(line)) {
					stopped = true;
					child.kill();
				}
			});
		} else {
			child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		}
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (error) => {
			failure = error;
		});
		child.on("close", (code, killedBy) => {
			if (lines) lines.close();
			if (failure || signal?.aborted || (code === null && !stopped)) {
				reject(
					failure ??
						(signal?.aborted
							? new Error("Operation aborted")
							: new Error(`Sandbox command ended by ${killedBy}`)),
				);
				return;
			}
			resolve({
				exitCode: stopped ? 0 : (code ?? 1),
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr).toString("utf8"),
			});
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/**
 * The wrapped command must run asynchronously, because `srt`'s proxy runs on this process's event loop.
 */
export function wrapExec(exec: Exec, shellPath: () => string | undefined): Exec {
	state.set({ ...state.get(), bashWrapLoaded: true });
	const reapingExec = reapDescendantsOfSimpleCommand(exec);
	return async (command, cwd, options) => {
		const { status, engine: sandbox, confinement } = state.get();
		if (status.kind === "off") return exec(command, cwd, options);
		if (status.kind === "unavailable" || !sandbox) {
			const reason = status.kind === "unavailable" ? status.reason : "it has not started";
			throw new Error(`The sandbox is on but cannot run: ${reason}`);
		}
		const commandId = randomUUID();
		try {
			const wrapped = await sandbox.wrapWithSandbox(
				withCommandEnv(command, confinement),
				shellPath(),
				commandConfig(options.signal, options.env ?? process.env),
				options.signal,
				{ commandId, commandText: command },
			);
			return await reapingExec(wrapped, cwd, options);
		} finally {
			const blocked = sandbox.annotateStderrWithSandboxFailures(commandId, "").trim();
			if (blocked) options.onData(Buffer.from(`\n${blocked}\n`));
			sandbox.cleanupAfterCommand();
		}
	};
}
