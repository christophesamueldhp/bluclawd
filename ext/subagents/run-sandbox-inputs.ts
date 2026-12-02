import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { sharedRef } from "../_shared/global-state.ts";
import { globalSandboxSetting, parseDefaultSecrets, realPathOfExistingPrefix } from "../sandbox/config.ts";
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
	releaseCwd?: string;
	state?: RunSandboxState;
}

const paths = Type.Array(Type.String());
const profile = Type.Union([
	Type.Object({ kind: Type.Union([Type.Literal("read-only"), Type.Literal("workspace")]) }),
	Type.Object({ kind: Type.Literal("custom"), read: paths, write: paths }),
]);
const policy = {
	cwd: Type.String(),
	settings: Type.Object({
		profile: Type.Optional(profile),
		allowedDomains: paths,
		allowWrite: paths,
		denyRead: paths,
		denyWrite: paths,
		denyUnixSockets: paths,
		credentialFiles: Type.Array(Type.Unknown()),
		defaultSecrets: Type.Optional(Type.Boolean()),
		written: Type.Record(Type.String(), Type.Unknown()),
	}),
};
const sandboxState = Type.Union([
	Type.Object({ kind: Type.Literal("off") }),
	Type.Object({ kind: Type.Literal("on"), ...policy }),
	Type.Object({
		kind: Type.Literal("unavailable"),
		reason: Type.String(),
		policy: Type.Optional(Type.Object(policy)),
		policyInvalid: Type.Optional(Type.Literal(true)),
	}),
]);

export type RunSandboxState = Static<typeof sandboxState>;

export const liveRunSandbox = sharedRef<
	{ inputs: RunSandboxInputs; checkRead?: (path: string) => string | undefined } | undefined
>("live-run-sandbox", undefined);

export const sandboxOffRunNames = sharedRef<(sessionId: string) => string[]>("sandbox-off-run-names", () => []);

export const defaultRunSandboxInputs: RunSandboxInputs = { defaultSecrets: true, respectGitignore: true, releases: [] };

export function isRunSandboxInputs(value: unknown): value is RunSandboxInputs {
	return (
		!!value &&
		typeof value === "object" &&
		"defaultSecrets" in value &&
		typeof value.defaultSecrets === "boolean" &&
		(!("respectGitignore" in value) || typeof value.respectGitignore === "boolean") &&
		"releases" in value &&
		validSandboxReleases(value.releases) &&
		(!("releaseCwd" in value) || typeof value.releaseCwd === "string") &&
		(!("state" in value) || Value.Check(sandboxState, value.state))
	);
}

export function runSandboxPolicy(state: RunSandboxState | undefined) {
	return state?.kind === "on" ? state : state?.kind === "unavailable" ? state.policy : undefined;
}

export function needsRunContainment(state: RunSandboxState | undefined): boolean {
	return state?.kind !== "off" && state?.kind !== "unavailable";
}

export function admitRunSandboxInputs(
	readSettings: () => SettingsManager,
	cwd: string,
): { ok: true; inputs: RunSandboxInputs } | { ok: false; error: string } {
	const live = liveRunSandbox.get();
	if (live) return { ok: true, inputs: live.inputs };
	try {
		const settings = readSettings();
		const global = settings.getGlobalSettings();
		const sandbox = "sandbox" in global ? global.sandbox : undefined;
		const setting = globalSandboxSetting(settings);
		if (setting.kind === "invalid") throw new Error(setting.reason);
		const defaultSecrets = parseDefaultSecrets(sandbox);
		if (typeof defaultSecrets === "string") throw new Error(defaultSecrets);
		const protectedPaths =
			setting.kind === "on"
				? releasedProjectPaths({ cwd, home: homedir(), globalAllowWrite: setting.settings.allowWrite })
				: [];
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
				state: { kind: "off" },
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
		releaseCwd: source,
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
		...current,
		defaultSecrets: previous.defaultSecrets || current.defaultSecrets,
		releases: previous.releases.filter((release) => releases.has(releaseTarget(release))),
	};
}
