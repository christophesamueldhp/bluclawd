import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { namesCredential } from "../_shared/credential-env.ts";
import { sharedRef } from "../_shared/global-state.ts";
import { workingDirectoryFoldsCase } from "../permissions/rules.ts";
import { realPathOfExistingPrefix, saveSandboxSettings } from "./config.ts";
import { PROTECTED_PROJECT_PATHS, sandboxPath } from "./confinement-config.ts";
import { canReleaseProjectSecret, HOME_SECRETS, projectSecretName } from "./default-secrets.ts";

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const releaseSchema = Type.Union([
	Type.Object({ kind: Type.Literal("env"), name: Type.String({ pattern: envName.source }) }),
	Type.Object({
		kind: Type.Literal("protected"),
		name: Type.Enum(PROTECTED_PROJECT_PATHS),
	}),
	Type.Object({ kind: Type.Literal("home-secret"), name: Type.Enum(HOME_SECRETS) }),
	Type.Object({ kind: Type.Literal("project-secret"), path: Type.String({ minLength: 1 }) }),
]);
export type SandboxRelease = Static<typeof releaseSchema>;
export const sessionReleases = sharedRef<readonly SandboxRelease[]>("sandbox-session-releases", []);
const releasesSchema = Type.Array(releaseSchema);
const folderReleasesSchema = Type.Record(Type.String(), releasesSchema);
type FolderReleases = Static<typeof folderReleasesSchema>;

export function validSandboxReleases(value: unknown): value is SandboxRelease[] {
	return (
		Value.Check(releasesSchema, value) &&
		value.every((release) => {
			if (release.kind === "env") return namesCredential(release.name) && release.name !== "EXA_API_KEY";
			if (release.kind !== "project-secret") return true;
			const { path } = release;
			return (
				childPath("/", join("/", path)) === path &&
				!/[\r\n\0]/.test(path) &&
				projectSecretName(basename(path).toLowerCase())
			);
		})
	);
}

export function globalFolderReleases(sandbox: unknown, cwd: string) {
	const value = sandbox && typeof sandbox === "object" && "releases" in sandbox ? sandbox.releases : undefined;
	return scopedFolderReleases(parseFolderReleases(value), cwd);
}

export function parseFolderReleases(value: unknown): FolderReleases {
	if (value === undefined) return {};
	if (!Value.Check(folderReleasesSchema, value)) {
		throw new Error("sandbox.releases must map real folder paths to lists of valid releases");
	}
	for (const [folder, releases] of Object.entries(value)) {
		if (!isAbsolute(folder) || join(folder) !== folder || /[\r\n\0]/.test(folder)) {
			throw new Error("sandbox.releases must use absolute, normalized folder paths");
		}
		if (!validSandboxReleases(releases)) throw new Error("sandbox.releases contains an invalid release");
	}
	return value;
}

function childPath(root: string, path: string): string | undefined {
	const child = relative(root, path);
	return child && child !== ".." && !child.startsWith(`..${sep}`) ? child : undefined;
}

function pathSpelling(path: string): string {
	return join(realPathOfExistingPrefix(dirname(path)), basename(path));
}

const invalidPath =
	"Choose a default secret or a protected path. For other paths, use sandbox.filesystem.allowWrite or sandbox.filesystem.denyRead in global settings.";

export function parseRelease(target: string, cwd: string, home: string): SandboxRelease {
	if (target.startsWith("env ")) {
		const name = target.slice(4).trim();
		if (!envName.test(name) || !namesCredential(name)) {
			throw new Error("Choose one credential variable, for example env GH_TOKEN.");
		}
		if (name === "EXA_API_KEY") throw new Error("EXA_API_KEY is always withheld by the sandbox.");
		return { kind: "env", name };
	}
	const path: unknown = target.startsWith('"') ? JSON.parse(target) : target;
	if (typeof path !== "string" || !path || /[\r\n\0]/.test(path)) throw new Error(invalidPath);
	const absolute = pathSpelling(sandboxPath(path, cwd, home));
	const foldCase = workingDirectoryFoldsCase(cwd);
	const normalize = (name: string) => (foldCase ? name.toLowerCase() : name);
	const homeSecret = HOME_SECRETS.find((name) => normalize(pathSpelling(join(home, name))) === normalize(absolute));
	if (homeSecret) return { kind: "home-secret", name: homeSecret };
	const child = childPath(realPathOfExistingPrefix(cwd), absolute);
	const projectPath = child && normalize(child);
	if (projectPath === ".claude/commands" || projectPath === ".claude/agents") {
		throw new Error(
			".claude is released as one unit, including settings, commands and agents. Use /sandbox allow .claude.",
		);
	}
	const protectedPath = PROTECTED_PROJECT_PATHS.find((name) => name === projectPath);
	if (protectedPath) return { kind: "protected", name: protectedPath };
	if (child && projectPath && projectSecretName(basename(projectPath))) return { kind: "project-secret", path: child };
	throw new Error(invalidPath);
}

export function releaseTarget(release: SandboxRelease): string {
	switch (release.kind) {
		case "env":
			return `env ${release.name}`;
		case "home-secret":
			return `~/${release.name}`;
		case "protected":
			return release.name;
		case "project-secret":
			return /\s|^"/.test(release.path) ? JSON.stringify(release.path) : release.path;
	}
}

export function releaseAppliesToPath(release: SandboxRelease, cwd: string): boolean {
	if (release.kind !== "project-secret") return true;
	try {
		const name = workingDirectoryFoldsCase(cwd) ? release.path.toLowerCase() : release.path;
		if (name.split(sep).slice(0, -1).some(projectSecretName)) return false;
		return canReleaseProjectSecret(join(realPathOfExistingPrefix(cwd), release.path));
	} catch {
		return false;
	}
}

export function saveFolderRelease({
	folder,
	release,
	allow,
}: {
	folder: string;
	release: SandboxRelease;
	allow: boolean;
}) {
	saveSandboxSettings((settings) => {
		const releases = parseFolderReleases(settings.releases);
		const target = releaseTarget(release);
		const retained = (releases[folder] ?? []).filter((entry) => releaseTarget(entry) !== target);
		if (allow) retained.push(release);
		if (retained.length) releases[folder] = retained;
		else delete releases[folder];
		return { ...settings, releases };
	});
}

type ScopedRelease = { folder: string; stored: SandboxRelease; release: SandboxRelease };

export function scopedFolderReleases(folders: FolderReleases, cwd: string): ScopedRelease[] {
	const root = realPathOfExistingPrefix(cwd);
	return Object.entries(folders).flatMap(([folder, releases]) => {
		if (folder !== root && !childPath(folder, root)) return [];
		return releases.flatMap<ScopedRelease>((release) => {
			if (release.kind !== "project-secret") return [{ folder, stored: release, release }];
			const path = childPath(root, join(folder, release.path));
			return path ? [{ folder, stored: release, release: { ...release, path } }] : [];
		});
	});
}

export function parseReleaseCommand(action: string) {
	const match = /^(allow|revoke)(?:\s+([\s\S]+))?$/.exec(action);
	if (!match) return;
	const target = match[2] ?? "";
	const scope = /\s+--(folder|session)$/.exec(target);
	return {
		allow: match[1] === "allow",
		folderScope: scope?.[1] === "folder",
		target: scope ? target.slice(0, scope.index).trimEnd() : target,
	};
}
