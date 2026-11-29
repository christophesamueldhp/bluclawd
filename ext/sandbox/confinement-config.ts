import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveDenyRulePath } from "../_shared/deny-rule-path.ts";
import { taskOutputRoot } from "../background-bash/output-path.ts";
import { pathRule } from "../permissions/rules.ts";
import type { SandboxSettings, UncheckedRuntimeConfig } from "./config.ts";

/**
 * A settings path as the sandbox takes it, absolute because `srt` on Linux skips a
 * pattern whose first component is a wildcard.
 */
export function sandboxPath(written: string, cwd: string, home: string): string {
	// `srt` refuses a deny glob ending in a separator, since as a pattern it can match no path.
	const path = written.replace(/(.)\/+$/, "$1");
	if (path.startsWith("//")) return path.slice(1);
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return isAbsolute(path) ? path : join(cwd, path);
}

export const PROTECTED_PROJECT_PATHS = [
	".pi",
	".agents",
	".git/hooks",
	".git/config",
	".vscode",
	".idea",
	".claude",
	".mcp.json",
] as const;

export function protectedProjectWritePaths(cwd: string, home: string, globalAllowWrite: readonly string[]): string[] {
	const released = new Set(globalAllowWrite.map((path) => resolve(sandboxPath(path, cwd, home))));
	return PROTECTED_PROJECT_PATHS.flatMap((entry) => {
		const path = resolve(cwd, entry);
		if (!released.has(path)) return [path];
		if (entry === ".pi" || entry === ".agents") return [];
		if (entry === ".claude") return [join(path, "commands"), join(path, "agents")];
		return [path];
	});
}

export function sandboxWriteDenies(cwd: string, home: string, globalAllowWrite: readonly string[]) {
	return [...protectedProjectWritePaths(cwd, home, globalAllowWrite), taskOutputRoot(home)].map((path) => ({
		path,
		literal: true as const,
	}));
}

export function agentCredentialPaths(agentDir = getAgentDir()): string[] {
	return [resolve(agentDir, "auth.json"), resolve(agentDir, "bluclawd", "accounts.json")];
}

export function runtimeConfig(
	settings: SandboxSettings,
	denyRules: string[],
	cwd: string,
	home: string,
	tmp: string,
	ownServerDirs: string[],
	ownAgentDirs: string[],
): UncheckedRuntimeConfig {
	const ruled = (verbs: string[]) =>
		denyRules.flatMap((rule) => {
			const parsed = pathRule(rule);
			return parsed && verbs.includes(parsed.verb) ? [resolveDenyRulePath(parsed.path, cwd, home)] : [];
		});
	const paths = (list: string[], rulePaths: string[] = []) => [
		...new Set([...rulePaths, ...list.map((path) => sandboxPath(path, cwd, home))]),
	];
	const { network, filesystem, credentials, ...rest } = settings.written;
	const credentialDenies = new Set([...ownServerDirs, ...ownAgentDirs.flatMap(agentCredentialPaths)]);
	return {
		...rest,
		// Credential denies take precedence over `allowRead`.
		credentials: {
			...(credentials as object),
			files: [...settings.credentialFiles, ...Array.from(credentialDenies, (path) => ({ path, mode: "deny" }))],
		},
		network: {
			deniedDomains: [],
			...(network as object),
			allowedDomains: [...settings.allowedDomains],
			// After the user's own entries, so no setting drops it; srt denies these over every Unix-socket allow (macOS).
			denyUnixSockets: [...new Set([...settings.denyUnixSockets, ...ownServerDirs])],
		},
		filesystem: {
			...(filesystem as object),
			denyRead: paths(settings.denyRead, ruled(["Read"])),
			allowWrite: paths([cwd, tmp, ...settings.allowWrite]),
			denyWrite: [
				...paths([...settings.denyWrite, ...ownAgentDirs], ruled(["Edit", "Write"])),
				...sandboxWriteDenies(cwd, home, settings.allowWrite),
			],
		},
	};
}
