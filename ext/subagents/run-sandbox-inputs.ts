import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { globalSandboxSetting, realPathOfExistingPrefix } from "../sandbox/config.ts";
import { releasedProjectPaths } from "../sandbox/confinement-config.ts";
import {
	globalFolderReleases,
	releaseTarget,
	type SandboxRelease,
	sessionReleases,
	validSandboxReleases,
} from "../sandbox/releases.ts";
import { globalRespectGitignore } from "../sandbox/search-settings.ts";
import { within } from "./run-workspace.ts";

export interface RunSandboxInputs {
	defaultSecrets: boolean;
	respectGitignore?: boolean;
	releases: readonly SandboxRelease[];
}

export const defaultRunSandboxInputs: RunSandboxInputs = { defaultSecrets: true, respectGitignore: true, releases: [] };

export function isRunSandboxInputs(value: unknown): value is RunSandboxInputs {
	return (
		!!value &&
		typeof value === "object" &&
		"defaultSecrets" in value &&
		typeof value.defaultSecrets === "boolean" &&
		(!("respectGitignore" in value) || typeof value.respectGitignore === "boolean") &&
		"releases" in value &&
		validSandboxReleases(value.releases)
	);
}

export function admitRunSandboxInputs(
	settings: SettingsManager,
	cwd: string,
): { ok: true; inputs: RunSandboxInputs } | { ok: false; error: string } {
	try {
		const global = settings.getGlobalSettings();
		const sandbox = "sandbox" in global ? global.sandbox : undefined;
		const setting = globalSandboxSetting(settings);
		if (setting.kind === "invalid") throw new Error(setting.reason);
		const defaultSecrets =
			sandbox && typeof sandbox === "object" && "defaultSecrets" in sandbox ? sandbox.defaultSecrets : undefined;
		if (defaultSecrets !== undefined && typeof defaultSecrets !== "boolean") {
			throw new Error("sandbox.defaultSecrets is not true or false");
		}
		const protectedPaths =
			setting.kind === "on" ? releasedProjectPaths(cwd, homedir(), setting.settings.allowWrite) : [];
		const releases: SandboxRelease[] = [
			...sessionReleases.get(),
			...globalFolderReleases(sandbox, cwd).map(({ release }) => release),
			...Array.from(protectedPaths, (name) => ({ kind: "protected" as const, name })),
		];
		return {
			ok: true,
			inputs: {
				defaultSecrets: defaultSecrets !== false,
				respectGitignore: globalRespectGitignore(settings),
				releases,
			},
		};
	} catch (error) {
		return { ok: false, error: `Cannot launch subagent: its sandbox policy could not be read (${String(error)}).` };
	}
}

export function rebaseRunSandboxInputs(inputs: RunSandboxInputs, parentCwd: string, source: string): RunSandboxInputs {
	const parent = realPathOfExistingPrefix(parentCwd);
	return {
		...inputs,
		releases: inputs.releases.flatMap<SandboxRelease>((release) => {
			if (release.kind !== "project-secret") return [release];
			const path = join(parent, release.path);
			return within(source, path) ? [{ ...release, path: relative(source, path) }] : [];
		}),
	};
}

export function narrowRunSandboxInputs(
	previous: RunSandboxInputs = defaultRunSandboxInputs,
	current: RunSandboxInputs,
): RunSandboxInputs {
	const releases = new Set(current.releases.map(releaseTarget));
	return {
		defaultSecrets: previous.defaultSecrets || current.defaultSecrets,
		respectGitignore: previous.respectGitignore ?? true,
		releases: previous.releases.filter((release) => releases.has(releaseTarget(release))),
	};
}
