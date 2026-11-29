import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { workingDirectoryFoldsCase } from "../permissions/rules.ts";
import { agentDirs, ownAndDefaultServerDirs, realPathOfExistingPrefix, type SandboxSettings } from "./config.ts";
import { protectedProjectWritePaths, runtimeConfig } from "./confinement-config.ts";
import { runSandboxCommand } from "./runtime.ts";

const WRITE_FAILED = 51;
const WRITE_HELPER = `if [ -n "$2" ]; then /bin/mkdir -p -- "$2" || exit ${WRITE_FAILED}; fi
/bin/cat > "$1" || exit ${WRITE_FAILED}`;

function within(root: string, path: string): boolean {
	const difference = relative(root, path);
	return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

export function createConfinement({
	settings,
	denyRules,
	workspace: { cwd, tmp },
	home = homedir(),
	ownServerDirs = ownAndDefaultServerDirs(),
	ownAgentDirs = agentDirs(),
}: {
	settings: SandboxSettings;
	denyRules: string[];
	workspace: { cwd: string; tmp: string };
	home?: string;
	ownServerDirs?: string[];
	ownAgentDirs?: string[];
}) {
	const config = runtimeConfig(settings, denyRules, cwd, home, tmp, ownServerDirs, ownAgentDirs);
	const protectedPaths = protectedProjectWritePaths(cwd, home, settings.allowWrite);
	const writeFile = async (path: string, content: string, createParents: boolean) => {
		const result = await runSandboxCommand(
			["/bin/sh", "-c", WRITE_HELPER, "bluclawd-write", path, createParents ? dirname(path) : ""],
			cwd,
			content,
		);
		if (result.exitCode === 0) return;
		if (result.exitCode === WRITE_FAILED && config.filesystem.disabled !== true) {
			const target = realPathOfExistingPrefix(path);
			const fold = workingDirectoryFoldsCase(cwd);
			const covers = (root: string, file: string) =>
				fold ? within(root.toLowerCase(), file.toLowerCase()) : within(root, file);
			const protectedPath = protectedPaths.find(
				(root) => covers(root, path) || covers(realPathOfExistingPrefix(root), target),
			);
			if (protectedPath) {
				const name = relative(cwd, protectedPath);
				throw new Error(`Sandbox refused to write ${path}: protected path ${name}.`);
			}
			const denied = /permission denied|operation not permitted|read-only file system/i.test(result.stderr);
			if (denied && !config.filesystem.allowWrite.some((root) => covers(realPathOfExistingPrefix(root), target))) {
				throw new Error(`Sandbox refused to write ${path}: outside the workspace profile's writable area.`);
			}
		}
		throw new Error(
			`Sandbox write failed for ${path}: ${result.stderr || `helper exited with code ${result.exitCode}`}`,
		);
	};
	return {
		config,
		fileTools: {
			write: createWriteToolDefinition(cwd, {
				operations: {
					// The same sandbox invocation creates parent directories and writes the file.
					mkdir: async () => {},
					writeFile: (path, content) => writeFile(path, content, true),
				},
			}),
			edit: createEditToolDefinition(cwd, {
				operations: {
					access: (path) => access(path, constants.R_OK | constants.W_OK),
					readFile,
					writeFile: (path, content) => writeFile(path, content, false),
				},
			}),
		},
	};
}
