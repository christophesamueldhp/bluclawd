import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
	type BashOperations,
	createEditToolDefinition,
	createLocalBashOperations,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { runMachMarker } from "../../daemon/run-members.ts";
import { namesCredential } from "../_shared/credential-env.ts";
import { resolveDenyRulePath } from "../_shared/deny-rule-path.ts";
import { diag } from "../_shared/diag.ts";
import { pathRule } from "../permissions/rules.ts";
import { agentCredentialPaths, checkRuntimeConfig, linuxGlobRefusal, type SandboxSettings } from "../sandbox/config.ts";
import { createSearchGrep } from "../sandbox/confined-grep.ts";
import { createConfinement } from "../sandbox/confinement.ts";
import { sandboxPath } from "../sandbox/confinement-config.ts";
import { endRunProcesses, prepareRunContainment } from "../sandbox/run-containment.ts";
import { type AskNetwork, runLocalCommand, type runSandboxCommand, spawnSandboxCommand } from "../sandbox/runtime.ts";
import { createSearchFind } from "../sandbox/search-find.ts";
import type { RpcDenyRules } from "./rpc-child.ts";
import {
	defaultRunSandboxInputs,
	type RunSandboxInputs,
	rebaseRunSandboxInputs,
	runSandboxPolicy,
} from "./run-sandbox-inputs.ts";
import { runUnconfinedCommand } from "./run-unconfined-command.ts";
import { within } from "./run-workspace.ts";

export interface RunShellScope {
	runId: string;
	runDir: string;
	workspace: { root: string; source: string; gitDir: string };
	deny: RpcDenyRules[];
}

export const runShellTmp = (agentDir: string, runId: string): string =>
	join(realpathSync(agentDir), "bluclawd", "run-tmp", runId);

const SHARED_WRITABLE = ["/tmp/claude", "/private/tmp/claude", "~/.npm/_logs", "~/.claude/debug"];
const PANE_ONLY_ENV = ["PI_SERVER_DIR", "TMUX", "TMUX_PANE"];
export const RUN_SANDBOX_RUNTIME_TOOLS = new Set(["bash", "write", "edit", "grep"]);

function pathRules(deny: RpcDenyRules[], workspace: RunShellScope["workspace"] | undefined, home: string): string[] {
	return deny.flatMap(({ cwd, rules }) =>
		rules.flatMap((rule) => {
			const parsed = pathRule(rule);
			if (!parsed) return [];
			const path = resolveDenyRulePath(parsed.path, cwd, home);
			const absolute = (file: string) => `${parsed.verb}(/${file})`;
			return workspace && within(workspace.source, path)
				? [absolute(path), absolute(join(workspace.root, relative(workspace.source, path)))]
				: [absolute(path)];
		}),
	);
}

type Scope = Omit<RunShellScope, "workspace"> & { workspace?: RunShellScope["workspace"]; cwd?: string };
type Exec = BashOperations["exec"];

export function createRunShell(
	scope: Scope,
	{
		agentDir,
		ask,
		sandbox = defaultRunSandboxInputs,
		processCleanupUncertain = () => {},
	}: {
		agentDir: string;
		ask: AskNetwork;
		sandbox?: RunSandboxInputs;
		processCleanupUncertain?: () => void;
	},
) {
	const { state, defaultSecrets, respectGitignore = true, releases } = sandbox;
	const { workspace } = scope;
	const cwd = workspace?.root ?? scope.cwd ?? process.cwd();
	const local = createLocalBashOperations({ shellPath: "/bin/bash" });
	const runEnv = (source = process.env): NodeJS.ProcessEnv =>
		Object.fromEntries(
			Object.entries(source).filter(([name]) => !name.startsWith("BLUCLAWD_") && !PANE_ONLY_ENV.includes(name)),
		);
	let queue = Promise.resolve();
	function enqueue<T>(run: () => Promise<T>): Promise<T> {
		const task = queue.then(run);
		queue = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}
	if (state?.kind === "off") {
		const localCwd = scope.cwd ?? cwd;
		const search = { cwd: localCwd, respectGitignore };
		const exec: Exec = (command, commandCwd, options) =>
			enqueue(() =>
				runUnconfinedCommand(
					command,
					commandCwd,
					{ ...options, env: runEnv(options.env) },
					processCleanupUncertain,
				),
			);
		return {
			kind: "off" as const,
			cwd: localCwd,
			exec,
			commandEnv: runEnv,
			fileTools: {
				read: createReadToolDefinition(localCwd),
				ls: createLsToolDefinition(localCwd),
				find: createSearchFind(search),
				grep: createSearchGrep({ ...search, runCommand: runLocalCommand }),
				write: createWriteToolDefinition(localCwd),
				edit: createEditToolDefinition(localCwd),
			},
			policyError: async () => undefined,
			uncontained: () => undefined,
		};
	}
	const tmp = runShellTmp(agentDir, scope.runId);
	const home = homedir();
	const policy = runSandboxPolicy(state);
	const on = policy?.settings;
	const parentCwd = policy?.cwd ?? cwd;
	const absolute = (path: string) => sandboxPath(path, parentCwd, home);
	const mappedPaths = (paths: readonly string[]) =>
		paths
			.map(absolute)
			.flatMap((path) =>
				workspace && within(workspace.source, path)
					? [path, join(workspace.root, relative(workspace.source, path))]
					: [path],
			);
	const network = on?.written.network;
	const networkLimits = network && typeof network === "object" ? network : {};
	const credentials = on?.written.credentials;
	const deniedFiles = (on?.credentialFiles ?? []).flatMap((entry) =>
		entry && typeof entry === "object" && "path" in entry && typeof entry.path === "string" ? [entry.path] : [],
	);
	const envVars =
		credentials && typeof credentials === "object" && "envVars" in credentials ? credentials.envVars : [];
	const hiddenEnv = new Set(
		Array.isArray(envVars)
			? envVars.flatMap((entry: unknown) =>
					entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string"
						? [entry.name]
						: [],
				)
			: [],
	);
	const parentProfile = on?.profile;
	const profile =
		parentProfile?.kind === "read-only"
			? { kind: "read-only" as const }
			: parentProfile?.kind === "custom"
				? {
						kind: "custom" as const,
						read: [parentCwd, ...parentProfile.read.map(absolute), ...parentProfile.write.map(absolute)],
						write: workspace ? [workspace.root] : [],
					}
				: { kind: workspace ? ("workspace" as const) : ("read-only" as const) };
	const marker = runMachMarker(scope.runId);
	const settings: SandboxSettings = {
		profile,
		allowWrite: [],
		defaultSecrets,
		allowedDomains: on?.allowedDomains ?? [],
		denyUnixSockets: on?.denyUnixSockets ?? [],
		denyRead: [realpathSync(agentDir), ...mappedPaths([...(on?.denyRead ?? []), ...deniedFiles])],
		denyWrite: [
			scope.runDir,
			...SHARED_WRITABLE,
			...(workspace ? [join(workspace.root, ".git"), workspace.gitDir] : [join(cwd, ".git")]),
			...mappedPaths(on?.denyWrite ?? []),
		],
		credentialFiles: agentCredentialPaths(agentDir).map((path) => ({ path, mode: "deny" })),
		written: {
			filesystem: { allowRead: [cwd, tmp] },
			network: {
				deniedDomains: "deniedDomains" in networkLimits ? networkLimits.deniedDomains : [],
				...("strictAllowlist" in networkLimits && { strictAllowlist: networkLimits.strictAllowlist }),
				allowMachLookup: [marker],
			},
			credentials: { envVars: [...hiddenEnv].map((name) => ({ name, mode: "deny" })) },
		},
	};
	const confinement = createConfinement({
		workspace: { cwd, tmp },
		respectGitignore,
		home,
		ownAgentDirs: [],
		releases,
		...(policy &&
			parentCwd !== cwd && {
				sourceSecrets: {
					cwd: parentCwd,
					releases: rebaseRunSandboxInputs(sandbox, sandbox.releaseCwd ?? parentCwd, parentCwd).releases,
				},
			}),
		denyRules: pathRules(scope.deny, workspace, home),
		settings,
		runCommand: runHelper,
	});

	let checked: ReturnType<typeof checkRuntimeConfig> | undefined;
	const check = () => {
		checked ??= checkRuntimeConfig(confinement.config).catch((error: unknown) => String(error));
		return checked;
	};
	const prepare = async () => {
		if (state?.kind === "unavailable") return `its orchestrator's sandbox cannot run: ${state.reason}`;
		const config = await check();
		if (typeof config === "string") return `its sandbox cannot be set up: ${config}`;
		const containment = await prepareRunContainment();
		if (!containment.ok) return `this run's commands cannot be contained: ${containment.reason}`;
		const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
		if (!SandboxManager.isSupportedPlatform()) return `the sandbox does not support ${process.platform}`;
		const { errors } = SandboxManager.checkDependencies();
		if (errors.length > 0) return `the sandbox cannot run: ${errors.join("; ")}`;
		mkdirSync(tmp, { recursive: true, mode: 0o700 });
		// The runtime gives commands this as their TMPDIR, instead of a temp directory every sandbox shares.
		process.env.CLAUDE_CODE_TMPDIR = tmp;
		await SandboxManager.initialize(config, ask, false);
		const globRefusal = linuxGlobRefusal(SandboxManager.getLinuxGlobPatternWarnings());
		if (globRefusal) {
			await SandboxManager.reset();
			return globRefusal;
		}
		return { manager: SandboxManager, config, contained: { helper: containment.helper, marker } };
	};

	let ready: ReturnType<typeof prepare> | undefined;
	const ensureReady = () => {
		const preparationStarted = Date.now();
		const prepared = (outcome: Record<string, unknown>) =>
			diag(agentDir, "sandbox.prepare", { run: scope.runId, ms: Date.now() - preparationStarted, ...outcome });
		if (!ready) diag(agentDir, "sandbox.prepare.start", { run: scope.runId });
		ready ??= prepare().then(
			(result) => {
				prepared(typeof result === "string" ? { refused: result } : {});
				if (typeof result === "string") ready = undefined;
				return result;
			},
			(error: unknown) => {
				prepared({ error: String(error) });
				ready = undefined;
				throw error;
			},
		);
		return ready;
	};
	let uncontained: string | undefined;
	function execute<T>(
		signal: AbortSignal | undefined,
		run: (
			wrap: (command: string, commandId: string) => Promise<string>,
			annotate: (id: string, stderr: string) => string,
		) => Promise<T>,
	): Promise<T> {
		return enqueue(async () => {
			if (uncontained) throw new Error(uncontained);
			signal?.throwIfAborted();
			const shell = await ensureReady();
			if (typeof shell === "string") throw new Error(`Refused: ${shell}.`);
			const started = Date.now();
			diag(agentDir, "sandbox.command.start", { run: scope.runId });
			const { manager, config, contained } = shell;
			const filesystem = confinement.commandFilesystem(config.filesystem, process.platform, signal);
			const result = await run(
				(command, commandId) =>
					manager.wrapWithSandbox(command, "/bin/bash", { filesystem }, signal, {
						commandId,
						commandText: command,
					}),
				(id, stderr) => manager.annotateStderrWithSandboxFailures(id, stderr),
			).then(
				(value) => ({ ok: true as const, value }),
				(error: unknown) => ({ ok: false as const, error }),
			);
			manager.cleanupAfterCommand();
			diag(agentDir, "sandbox.command", {
				run: scope.runId,
				ms: Date.now() - started,
				...(result.ok ? {} : { error: String(result.error) }),
			});
			if (!(await endRunProcesses(contained))) {
				uncontained =
					"Refused: processes a shell command of this run started could not all be ended, so it runs nothing more.";
				throw new Error(uncontained);
			}
			if (!result.ok) throw result.error;
			return result.value;
		});
	}

	function runHelper(...[argv, commandCwd, input, options = {}]: Parameters<typeof runSandboxCommand>) {
		const { HOME, PATH } = process.env;
		return execute(options.signal, (wrap, annotate) =>
			spawnSandboxCommand(argv, commandCwd, input, options, {
				env: { HOME, PATH, TMPDIR: tmp, LC_ALL: "C" },
				wrap,
				annotate,
			}),
		);
	}

	const commandEnv = (source = process.env): NodeJS.ProcessEnv => ({
		...Object.fromEntries(
			Object.entries(runEnv(source)).filter(
				([name]) =>
					name !== "EXA_API_KEY" &&
					!hiddenEnv.has(name) &&
					(!namesCredential(name) || confinement.releasedEnv.has(name)),
			),
		),
		TMPDIR: tmp,
	});
	const exec: Exec = (command, commandCwd, options) =>
		execute(options.signal, async (wrap) => {
			const wrapped = await wrap(command, randomUUID());
			return local.exec(wrapped, commandCwd, {
				...options,
				env: commandEnv(options.env),
			});
		});
	return {
		kind: "contained" as const,
		exec,
		commandEnv,
		tmp,
		checkRead: (path: string) => confinement.checkPath("read", path),
		integrationWriteRefusal: (path?: string) => {
			if (state?.kind === "unavailable") return `its orchestrator's sandbox cannot run: ${state.reason}`;
			if (confinement.profile === "read-only") return "the read-only profile does not allow Integration";
			return path === undefined ? undefined : confinement.checkPath("write", path);
		},
		delegationPolicy: { cwd, settings },
		fileTools: confinement.fileTools,
		prepare: ensureReady,
		policyError: async () => {
			const result = await check();
			return typeof result === "string" ? result : undefined;
		},
		uncontained: () => uncontained,
	};
}
