import { constants, existsSync } from "node:fs";
import { access, open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, matchesGlob, resolve } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	detectSupportedImageMimeTypeFromFile,
} from "@earendil-works/pi-coding-agent";
import { agentDirs, ownAndDefaultServerDirs, realPathOfExistingPrefix, type SandboxSettings } from "./config.ts";
import { createConfinedGrep } from "./confined-grep.ts";
import { agentCredentialPaths, protectedProjectWritePaths, runtimeConfig } from "./confinement-config.ts";
import { defaultSecrets } from "./default-secrets.ts";
import { createFilePolicy } from "./file-policy.ts";
import type { SandboxRelease } from "./releases.ts";
import { runSandboxCommand } from "./runtime.ts";

const WRITE_FAILED = 51;
const WRITE_HELPER = `if [ -n "$2" ]; then /bin/mkdir -p -- "$2" || exit ${WRITE_FAILED}; fi
/bin/cat > "$1" || exit ${WRITE_FAILED}`;

export function createConfinement({
	settings,
	denyRules,
	releases = [],
	workspace: { cwd, tmp },
	home = homedir(),
	ownServerDirs = ownAndDefaultServerDirs(),
	ownAgentDirs = agentDirs(),
	runCommand = runSandboxCommand,
}: {
	settings: SandboxSettings;
	denyRules: string[];
	releases?: readonly SandboxRelease[];
	workspace: { cwd: string; tmp: string };
	home?: string;
	ownServerDirs?: string[];
	ownAgentDirs?: string[];
	runCommand?: typeof runSandboxCommand;
}) {
	const config = runtimeConfig(settings, denyRules, cwd, home, tmp, ownServerDirs, ownAgentDirs, releases);
	const profile = settings.profile?.kind ?? "workspace";
	const secrets = defaultSecrets(
		cwd,
		home,
		settings.defaultSecrets !== false && config.filesystem.disabled !== true,
		releases,
	);
	const checkPath = createFilePolicy({
		config,
		cwd,
		home,
		credentialPaths: [...ownServerDirs, ...ownAgentDirs.flatMap(agentCredentialPaths)],
		credentialFiles: settings.credentialFiles,
		denyRules,
		protectedPaths: protectedProjectWritePaths(cwd, home, settings.allowWrite, releases),
		profile,
		defaultSecret: secrets.targetFor,
	});
	const commandEnv: Record<string, string> = {};
	if (config.filesystem.disabled !== true && profile !== "workspace") {
		commandEnv.TMPDIR = tmp;
		const gitConfig = process.env.GIT_CONFIG_GLOBAL || join(home, ".gitconfig");
		if (profile === "custom" && checkPath("read", resolve(cwd, gitConfig))) {
			const xdgGitConfig = resolve(cwd, process.env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config");
			commandEnv.GIT_CONFIG_GLOBAL = checkPath("read", xdgGitConfig) ? "/dev/null" : xdgGitConfig;
		}
	}
	const readablePath = (path: string, access: "read" | "list" = "read") => {
		const resolved = realPathOfExistingPrefix(path);
		const reason = checkPath(access, path, resolved);
		if (reason) throw new Error(`Sandbox refused to read ${path}: ${reason}.`);
		return resolved;
	};
	const exists = (path: string) => existsSync(readablePath(path));
	const find = createFindToolDefinition(cwd);
	const writeFile = async (path: string, content: string, createParents: boolean) => {
		if (config.filesystem.disabled !== true) {
			const resolved = realPathOfExistingPrefix(path);
			const secret = secrets.targetFor(path) ?? secrets.targetFor(resolved);
			if (secret) {
				throw new Error(
					`Sandbox refused to write ${path}: default secret. The user can run /sandbox allow ${secret}.`,
				);
			}
		}
		const result = await runCommand(
			["/bin/sh", "-c", WRITE_HELPER, "bluclawd-write", path, createParents ? dirname(path) : ""],
			cwd,
			content,
		);
		if (result.exitCode === 0) return;
		if (result.exitCode === WRITE_FAILED && config.filesystem.disabled !== true) {
			const reason = checkPath("write", path);
			const accessDenied = /permission denied|operation not permitted|read-only file system/i.test(result.stderr);
			if (reason && (reason.startsWith("protected path ") || reason.startsWith("outside the ") || accessDenied)) {
				throw new Error(`Sandbox refused to write ${path}: ${reason}.`);
			}
		}
		throw new Error(
			`Sandbox write failed for ${path}: ${result.stderr || `helper exited with code ${result.exitCode}`}`,
		);
	};
	return {
		config,
		checkPath,
		profile,
		commandEnv,
		releasedEnv: new Set(releases.flatMap((release) => (release.kind === "env" ? [release.name] : []))),
		commandFilesystem: (
			filesystem: SandboxRuntimeConfig["filesystem"],
			platform: NodeJS.Platform,
			signal?: AbortSignal,
		) => secrets.commandFilesystem(filesystem, platform, (path) => !checkPath("read", path), signal),
		fileTools: {
			grep: createConfinedGrep(cwd, readablePath, runCommand),
			read: createReadToolDefinition(cwd, {
				operations: {
					access: (path) => access(readablePath(path), constants.R_OK),
					readFile: (path) => readFile(readablePath(path)),
					detectImageMimeType: (path) => detectSupportedImageMimeTypeFromFile(readablePath(path)),
					async *createReadStream(path, { signal }) {
						const handle = await open(readablePath(path), "r");
						try {
							const info = await handle.stat();
							const end = info.isFile() && info.size > 0 ? info.size - 1 : undefined;
							yield* handle.createReadStream({ end, signal, autoClose: false });
						} finally {
							await handle.close();
						}
					},
				},
			}),
			ls: createLsToolDefinition(cwd, {
				operations: {
					exists,
					stat: (path) => stat(readablePath(path, "list")),
					async readdir(path) {
						const entries = await readdir(readablePath(path), { withFileTypes: true });
						return entries
							.filter((entry) => !checkPath(entry.isFile() ? "list" : "read", join(path, entry.name)))
							.map((entry) => entry.name);
					},
				},
			}),
			find: {
				...find,
				execute(...args: Parameters<typeof find.execute>) {
					const signal = args[2];
					return createFindToolDefinition(cwd, {
						operations: {
							exists,
							async glob(pattern, root, { ignore, limit }) {
								const names: string[] = [];
								const matchPath = pattern.includes("/");
								const absolute = isAbsolute(pattern);
								const folded = pattern === pattern.toLowerCase();
								const match = matchPath && !absolute && !pattern.startsWith("**/") ? `**/${pattern}` : pattern;
								const directories = [""];
								for (const dir of directories) {
									signal?.throwIfAborted();
									for (const entry of await readdir(readablePath(join(root, dir)), { withFileTypes: true })) {
										const path = join(dir, entry.name);
										if (
											ignore.some((glob) => matchesGlob(path, glob)) ||
											checkPath(entry.isFile() ? "list" : "read", join(root, path))
										)
											continue;
										const candidate = absolute ? join(root, path) : matchPath ? path : basename(path);
										if (matchesGlob(folded ? candidate.toLowerCase() : candidate, match)) {
											names.push(path);
											if (names.length === limit) return names;
										}
										if (entry.isDirectory()) directories.push(path);
									}
								}
								return names;
							},
						},
					}).execute(...args);
				},
			},
			write: createWriteToolDefinition(cwd, {
				operations: {
					// The same sandbox invocation creates parent directories and writes the file.
					mkdir: async () => {},
					writeFile: (path, content) => writeFile(path, content, true),
				},
			}),
			edit: createEditToolDefinition(cwd, {
				operations: {
					access: (path) => access(readablePath(path), constants.R_OK | constants.W_OK),
					readFile: (path) => readFile(readablePath(path)),
					writeFile: (path, content) => writeFile(path, content, false),
				},
			}),
		},
	};
}
