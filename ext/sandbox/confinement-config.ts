import { isAbsolute, join, resolve } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { getApplySeccompBinaryPath } from "@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js";
import { isAtOrUnder, normalizePathForSandbox } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveDenyRulePath } from "../_shared/deny-rule-path.ts";
import { taskOutputRoot } from "../background-bash/output-path.ts";
import { pathRule } from "../permissions/rules.ts";
import type { SandboxSettings, UncheckedRuntimeConfig } from "./config.ts";
import type { SandboxRelease } from "./releases.ts";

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

type MandatoryWriteDenyRelease = NonNullable<SandboxRuntimeConfig["filesystem"]["releaseMandatoryWriteDenies"]>[number];

const runtimeReleases: Partial<Record<(typeof PROTECTED_PROJECT_PATHS)[number], readonly MandatoryWriteDenyRelease[]>> =
	{
		".git/hooks": [".git/hooks"],
		".git/config": [".git/config"],
		".vscode": [".vscode"],
		".idea": [".idea"],
		".claude": [".claude/commands", ".claude/agents"],
		".mcp.json": [".mcp.json"],
	};

export function releasedProjectPaths(cwd: string, home: string, globalAllowWrite: readonly string[]) {
	const allowed = new Set(globalAllowWrite.map((path) => resolve(sandboxPath(path, cwd, home))));
	return new Set(PROTECTED_PROJECT_PATHS.filter((entry) => allowed.has(resolve(cwd, entry))));
}

export function protectedProjectWritePaths(
	cwd: string,
	home: string,
	globalAllowWrite: readonly string[],
	releases: readonly SandboxRelease[] = [],
): string[] {
	const released = allProtectedReleases(cwd, home, globalAllowWrite, releases);
	return PROTECTED_PROJECT_PATHS.filter((entry) => !released.has(entry)).map((entry) => resolve(cwd, entry));
}

function allProtectedReleases(
	cwd: string,
	home: string,
	globalAllowWrite: readonly string[],
	releases: readonly SandboxRelease[],
) {
	const released = releasedProjectPaths(cwd, home, globalAllowWrite);
	for (const release of releases) {
		if (release.kind === "protected") released.add(release.name);
	}
	return released;
}

export function mandatoryWriteDenyReleases(
	cwd: string,
	home: string,
	globalAllowWrite: readonly string[],
	releases: readonly SandboxRelease[] = [],
) {
	return [...allProtectedReleases(cwd, home, globalAllowWrite, releases)].flatMap(
		(entry) => runtimeReleases[entry] ?? [],
	);
}

export function sandboxWriteDenies(
	cwd: string,
	home: string,
	globalAllowWrite: readonly string[],
	releases: readonly SandboxRelease[] = [],
) {
	return [...protectedProjectWritePaths(cwd, home, globalAllowWrite, releases), taskOutputRoot(home)].map((path) => ({
		path,
		literal: true as const,
	}));
}

export function agentCredentialPaths(agentDir = getAgentDir()): string[] {
	return [resolve(agentDir, "auth.json"), resolve(agentDir, "bluclawd", "accounts.json")];
}

const unixSystemReads = ["/bin", "/sbin", "/usr", "/etc", "/dev"];

function systemReads(seccomp: unknown): string[] {
	if (process.platform === "darwin") {
		return [
			...unixSystemReads,
			"/private/etc",
			"/private/var/select/sh",
			"/System",
			"/Library/Apple",
			"/opt/homebrew",
		];
	}
	if (process.platform !== "linux") return [];
	const applyPath =
		seccomp && typeof seccomp === "object" && "applyPath" in seccomp && typeof seccomp.applyPath === "string"
			? seccomp.applyPath
			: undefined;
	const helper = getApplySeccompBinaryPath(applyPath);
	return [...unixSystemReads, "/lib", "/lib32", "/lib64", "/opt/node", "/proc", "/sys", ...(helper ? [helper] : [])];
}

export function runtimeConfig(
	settings: SandboxSettings,
	denyRules: string[],
	cwd: string,
	home: string,
	tmp: string,
	ownServerDirs: string[],
	ownAgentDirs: string[],
	releases: readonly SandboxRelease[] = [],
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
	const profile = settings.profile;
	const allowWrite = paths(
		profile?.kind === "custom"
			? [tmp, ...profile.write]
			: profile?.kind === "read-only"
				? [tmp]
				: [cwd, tmp, ...settings.allowWrite],
	);
	const customReads =
		profile?.kind === "custom"
			? paths([cwd, ...profile.read, ...systemReads(rest.seccomp), ...allowWrite])
			: undefined;
	const writableRoots = allowWrite.map((path) => normalizePathForSandbox(path));
	const implicitWrites =
		profile?.kind === "read-only" || profile?.kind === "custom"
			? [join(home, ".npm", "_logs"), join(home, ".claude", "debug"), "/tmp/claude", "/private/tmp/claude"]
					.filter((path) => {
						const real = normalizePathForSandbox(path);
						return !writableRoots.some((root) => isAtOrUnder(real, root));
					})
					.map((path) => ({ path, literal: true as const }))
			: [];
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
			releaseMandatoryWriteDenies: mandatoryWriteDenyReleases(cwd, home, settings.allowWrite, releases),
			denyRead: paths(settings.denyRead, [...(customReads ? ["/"] : []), ...ruled(["Read"])]),
			...(customReads && { allowRead: customReads.map((path) => ({ path, literal: true })) }),
			allowWrite,
			denyWrite: [
				...paths([...settings.denyWrite, ...ownAgentDirs], ruled(["Edit", "Write"])),
				...implicitWrites,
				...sandboxWriteDenies(cwd, home, settings.allowWrite, releases),
			],
		},
	};
}
