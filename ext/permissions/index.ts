import { homedir } from "node:os";
import type {
	ExtensionAPI,
	ExtensionContext,
	InlineExtension,
	ToolCallEventResult,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import * as forkSettings from "../_shared/settings.ts";
import { type StartupSettings, startupSettings } from "../_shared/startup-settings.ts";
import { STATUS_KEYS } from "../_shared/status-keys.ts";
import { timed } from "../_shared/timing.ts";
import { type ProjectTrust, trustBadge } from "../_shared/trust-badge.ts";
import {
	agentCredentialPaths,
	globalSandboxSetting,
	protectedProjectWritePaths,
	SANDBOX_FILE_WRITES_CONFINED,
	SANDBOX_SETTINGS_CHANGED,
} from "../sandbox/config.ts";
import { evaluateToolCallDeny, filterDeniedGrepToolResult } from "./policy.ts";
import { legacyAbsoluteDenyRule } from "./rules.ts";

export const TRUST_CYCLE: readonly ProjectTrust[] = ["always", "ask", "never"];
export const TRUST_CHANGED = "bluclawd:trust-changed";

export function trustStatusText(ctx: ExtensionContext, trust: ProjectTrust): string {
	return `${trustBadge(ctx.ui.theme, trust)} ${ctx.ui.theme.fg("dim", "(alt+m to cycle)")}`;
}

function settings(ctx: ExtensionContext): SettingsManager {
	return SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
}

export function projectTrust(ctx: ExtensionContext): ProjectTrust {
	return settings(ctx).getDefaultProjectTrust();
}

function refreshBadge(ctx: ExtensionContext, trust?: ProjectTrust): void {
	try {
		ctx.ui.setStatus(STATUS_KEYS.mode, trustStatusText(ctx, trust ?? projectTrust(ctx)));
	} catch {
		// Stale extension instance after a reload, with nothing to draw on.
	}
}

export async function setProjectTrust(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionContext,
	trust: ProjectTrust,
): Promise<void> {
	const sm = settings(ctx);
	sm.setDefaultProjectTrust(trust);
	await sm.flush();
	refreshBadge(ctx);
	ctx.ui.notify(`defaultProjectTrust: ${trust} — applies to projects opened from now on`, "info");
	pi.events.emit(TRUST_CHANGED, trust);
}

function builtInFileDenyRules(cwd: string, sm: SettingsManager, confinedWrites: boolean): string[] {
	const sandbox = globalSandboxSetting(sm);
	if (sandbox.kind !== "on") return [];
	const absoluteRulePath = (path: string) => `/${path.replaceAll("*", "\\*")}`;
	return [
		...(confinedWrites ? [] : protectedProjectWritePaths(cwd, homedir(), sandbox.settings.allowWrite)).map(
			(path) => `Edit(${absoluteRulePath(path)}/**)`,
		),
		...agentCredentialPaths().map((path) => `Read(${absoluteRulePath(path)})`),
	];
}

function factory(pi: ExtensionAPI): void {
	let deny: string[] = [];
	let builtInFileDeny: string[] = [];
	let cwd: string | undefined;
	let confinedWrites = false;

	function loadDeny(ctx: ExtensionContext, { settings: sm, errors }: StartupSettings): void {
		deny = forkSettings.denyRules(sm);
		for (const rule of deny) {
			const absolute = legacyAbsoluteDenyRule(rule);
			if (absolute !== undefined) {
				ctx.ui.notify(
					`Deny rule ${rule} is now relative to the working directory. Use ${absolute} for the absolute path.`,
					"warning",
				);
			}
		}
		for (const scope of forkSettings.invalidDenyScopes(sm)) {
			ctx.ui.notify(`${scope} permissions.deny is not a list of rules: none of it is in effect`, "warning");
		}
		// pi reads an unparseable settings file as empty, which would drop its deny rules without a warning.
		for (const { path, scope } of errors) {
			ctx.ui.notify(`${path ?? `${scope} settings`} could not be read: its deny rules are not in effect`, "warning");
		}
	}

	pi.on("session_start", async (event, ctx) => {
		cwd = ctx.cwd;
		const read = startupSettings(event, ctx);
		loadDeny(ctx, read);
		builtInFileDeny = builtInFileDenyRules(cwd, read.settings, confinedWrites);
		refreshBadge(ctx, read.settings.getDefaultProjectTrust());
	});

	function refreshBuiltInDeny() {
		if (cwd === undefined) return;
		const sm = SettingsManager.create(cwd, undefined, { projectTrusted: false });
		builtInFileDeny = builtInFileDenyRules(cwd, sm, confinedWrites);
	}

	pi.events.on(SANDBOX_SETTINGS_CHANGED, refreshBuiltInDeny);
	pi.events.on(SANDBOX_FILE_WRITES_CONFINED, () => {
		confinedWrites = true;
		refreshBuiltInDeny();
	});

	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		return evaluateToolCallDeny(deny, event.toolName, event.input, ctx.cwd, builtInFileDeny);
	});

	pi.on("tool_result", async (event, ctx): Promise<ToolResultEventResult | undefined> => {
		return filterDeniedGrepToolResult(
			[...deny, ...builtInFileDeny],
			{
				toolName: event.toolName,
				input: event.input as Record<string, unknown>,
				content: event.content as Array<{ type: string; text?: string; [k: string]: unknown }>,
				structuredContent: event.structuredContent,
				isError: event.isError,
			},
			ctx.cwd,
		);
	});

	pi.registerShortcut(Key.alt("m"), {
		description: "Cycle defaultProjectTrust (always / ask / never)",
		handler: async (ctx) => {
			const next = TRUST_CYCLE[(TRUST_CYCLE.indexOf(projectTrust(ctx)) + 1) % TRUST_CYCLE.length];
			await setProjectTrust(pi, ctx, next);
		},
	});
}

const permissionsExtension: InlineExtension = { name: "permissions", factory };
export default timed("permissions", permissionsExtension.factory);
