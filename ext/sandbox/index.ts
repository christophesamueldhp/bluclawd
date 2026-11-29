import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type InlineExtension,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { sharedRef } from "../_shared/global-state.ts";
import { denyRules, invalidDenyScopes } from "../_shared/settings.ts";
import { readSettings, startupSettings } from "../_shared/startup-settings.ts";
import { timed } from "../_shared/timing.ts";
import {
	globalSandboxSetting,
	isSandboxProfileName,
	realPathOfExistingPrefix,
	SANDBOX_PROFILES,
	saveSandboxSettings,
} from "./config.ts";
import { createConfinement } from "./confinement.ts";
import { prepareReaper } from "./reaper.ts";
import {
	type AskNetwork,
	forgetAllowedHosts,
	markSandboxUnavailable,
	noteHostAllowed,
	resetBashWrapOnLoad,
	type SandboxStatus,
	sandboxStatus,
	sandboxWraps,
	startConfinement,
	stopSandbox,
} from "./runtime.ts";

const runtimeTools = new Set(["bash", "monitor", "write", "edit", "grep"]);
const policyOnlyTools = new Set(["read", "ls", "find"]);
const filesystemDisabledNotice = "Filesystem protection is off for all tools (sandbox.filesystem.disabled).";
const sandboxUsage = "Usage: /sandbox [on|off|status] or /sandbox profile <read-only|workspace|custom>";
type FilePolicy = ReturnType<typeof createConfinement>;
const sessionTemp = sharedRef<string | undefined>("sandbox-session-temp", undefined);

function restrictedTemp(): string {
	const existing = sessionTemp.get();
	if (existing) return existing;
	const created = realPathOfExistingPrefix(mkdtempSync(join(tmpdir(), "bluclawd-sandbox-")));
	sessionTemp.set(created);
	return created;
}

export function networkAsker(context: () => ExtensionContext | undefined): { ask: AskNetwork; forget(): void } {
	const answers = new Map<string, Promise<boolean>>();
	let lastDialogSettled: Promise<unknown> = Promise.resolve();
	return {
		ask: ({ host, port }) => {
			const target = port === undefined ? host : `${host}:${port}`;
			let answer = answers.get(target);
			if (!answer) {
				answer = lastDialogSettled.then(async () => {
					// pi throws when an extension touches the ctx of a replaced session.
					try {
						const ctx = context();
						if (!ctx?.hasUI) return false;
						const allowed = await ctx.ui.confirm(
							"Network access",
							`Allow the model's commands to reach ${target} for this session?`,
						);
						if (allowed) noteHostAllowed(target);
						return allowed;
					} catch {
						return false;
					}
				});
				lastDialogSettled = answer;
				answers.set(target, answer);
			}
			return answer;
		},
		forget: () => {
			answers.clear();
			forgetAllowedHosts();
		},
	};
}

function notifyUnavailable(ctx: ExtensionContext, status: SandboxStatus, filePolicy: FilePolicy | undefined): void {
	if (status.kind !== "unavailable") return;
	let tools = "The model's shell and file tools are refused.";
	if (filePolicy) {
		const reads =
			filePolicy.config.filesystem.disabled === true
				? `read, ls and find can still run. ${filesystemDisabledNotice}`
				: "read, ls and find still use the sandbox policy.";
		tools = `bash, monitor, write, edit and grep are refused. ${reads}`;
	}
	ctx.ui.notify(`Sandbox cannot run: ${status.reason}. ${tools}`, "warning");
}

function endsBackgroundShells(reason: SessionShutdownEvent["reason"]): boolean {
	return reason === "quit";
}

function factory(pi: ExtensionAPI): void {
	resetBashWrapOnLoad();
	let ctx: ExtensionContext | undefined;
	let globalSettingsUnreadable = false;
	let registered = false;
	let filePolicy: FilePolicy | undefined;
	const asker = networkAsker(() => ctx);

	function registerFileTools(cwd: string) {
		if (registered || !pi.registerTool) return;
		const stock = {
			read: createReadToolDefinition(cwd),
			ls: createLsToolDefinition(cwd),
			find: createFindToolDefinition(cwd),
			grep: createGrepToolDefinition(cwd),
			write: createWriteToolDefinition(cwd),
			edit: createEditToolDefinition(cwd),
		};
		function activeTools(runtimeRequired: boolean) {
			const status = sandboxStatus();
			if (status.kind === "off") return stock;
			if (status.kind === "unavailable" && (runtimeRequired || !filePolicy)) {
				throw new Error(`Sandbox cannot run: ${status.reason}.`);
			}
			if (!filePolicy) throw new Error("Sandbox file tools are not ready.");
			return filePolicy.config.filesystem.disabled === true ? stock : filePolicy.fileTools;
		}
		pi.registerTool({
			...stock.read,
			defaultActive: false,
			execute: async (...args) => activeTools(false).read.execute(...args),
		});
		pi.registerTool({
			...stock.ls,
			defaultActive: false,
			execute: async (...args) => activeTools(false).ls.execute(...args),
		});
		pi.registerTool({
			...stock.find,
			defaultActive: false,
			execute: async (...args) => activeTools(false).find.execute(...args),
		});
		pi.registerTool({
			...stock.grep,
			defaultActive: false,
			execute: async (...args) => activeTools(true).grep.execute(...args),
		});
		pi.registerTool({
			...stock.write,
			defaultActive: false,
			execute: async (...args) => activeTools(true).write.execute(...args),
		});
		pi.registerTool({
			...stock.edit,
			defaultActive: false,
			execute: async (...args) => activeTools(true).edit.execute(...args),
		});
		registered = true;
	}

	async function applySettings(startCtx: ExtensionContext, startEvent?: SessionStartEvent): Promise<void> {
		ctx = startCtx;
		filePolicy = undefined;
		asker.forget();
		try {
			const { settings: sm, errors } = startEvent ? startupSettings(startEvent, startCtx) : readSettings(startCtx);
			const globalError = errors.find(({ scope }) => scope === "global");
			globalSettingsUnreadable = globalError !== undefined;
			if (globalError) {
				throw new Error(`${globalError.path ?? "global settings"} could not be read or parsed`);
			}
			const setting = globalSandboxSetting(sm);
			if (setting.kind === "off") {
				await stopSandbox();
				return;
			}
			if (setting.kind === "invalid") throw new Error(setting.reason);
			const projectError = errors.find(({ scope }) => scope === "project");
			if (projectError) {
				throw new Error(`${projectError.path ?? "project settings"} could not be read or parsed`);
			}
			const invalidDenyScope = invalidDenyScopes(sm)[0];
			if (invalidDenyScope) {
				const dir = invalidDenyScope === "global" ? getAgentDir() : join(startCtx.cwd, CONFIG_DIR_NAME);
				throw new Error(`${join(dir, "settings.json")}: permissions.deny is not a list of rules`);
			}
			const confinement = createConfinement({
				settings: setting.settings,
				denyRules: denyRules(sm),
				workspace: {
					cwd: startCtx.cwd,
					tmp:
						!setting.settings.profile || setting.settings.profile.kind === "workspace"
							? tmpdir()
							: restrictedTemp(),
				},
			});
			const status = await startConfinement(confinement, asker.ask);
			if (status.kind !== "unavailable" || !status.policyInvalid) filePolicy = confinement;
			registerFileTools(startCtx.cwd);
			notifyUnavailable(startCtx, status, filePolicy);
			const problem = status.kind === "ready" ? await prepareReaper() : undefined;
			if (problem)
				startCtx.ui.notify(
					`Sandbox cannot end a command's escaped descendants with it: ${problem}. Commands still run; restart pi once it is fixed.`,
					"warning",
				);
		} catch (error) {
			const status = markSandboxUnavailable(error instanceof Error ? error.message : String(error));
			notifyUnavailable(startCtx, status, filePolicy);
			registerFileTools(startCtx.cwd);
		}
	}

	pi.on("session_start", async (event, startCtx) => applySettings(startCtx, event));

	pi.registerCommand("sandbox", {
		description: sandboxUsage,
		getArgumentCompletions: (prefix) =>
			["on", "off", "status", ...SANDBOX_PROFILES.map((name) => `profile ${name}`)]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, commandCtx) => {
			let action = args.trim();
			if (!action && commandCtx.hasUI) {
				const status = sandboxStatus();
				const choice = await commandCtx.ui.select(`Sandbox: ${status.kind}`, ["Status", "Turn on", "Turn off"]);
				if (choice === undefined) return;
				action = choice === "Turn on" ? "on" : choice === "Turn off" ? "off" : "status";
			}
			if (!action) action = "status";
			const profile = action.startsWith("profile ") ? action.slice("profile ".length).trim() : undefined;
			const update = isSandboxProfileName(profile)
				? { profile }
				: action === "on" || action === "off"
					? { enabled: action === "on" }
					: undefined;
			if (action !== "status" && !update) {
				commandCtx.ui.notify(sandboxUsage, "warning");
				return;
			}
			if (update) {
				await commandCtx.waitForIdle();
				try {
					saveSandboxSettings(update);
				} catch (error) {
					commandCtx.ui.notify(
						`Could not save sandbox settings: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
					return;
				}
				await applySettings(commandCtx);
			}
			const status = sandboxStatus();
			if (status.kind === "unavailable") {
				if (action === "status") notifyUnavailable(commandCtx, status, filePolicy);
				return;
			}
			const profileName = status.kind === "ready" ? filePolicy?.profile : profile;
			commandCtx.ui.notify(
				`Sandbox: ${status.kind === "ready" ? "on" : "off"}.${profileName ? ` Profile: ${profileName}.` : ""}${status.kind === "ready" && status.filesystemDisabled ? ` ${filesystemDisabledNotice}` : ""}${status.kind === "ready" && !sandboxWraps() ? " Enable bluclawd's background-bash extension; bash is blocked without it." : ""}${update ? " Saved globally. Restart existing background jobs; they do not change sandbox mode." : ""}`,
				status.kind === "ready" && status.filesystemDisabled ? "warning" : "info",
			);
		},
	});

	pi.on("session_shutdown", async (event) => {
		if (!endsBackgroundShells(event.reason)) return;
		await stopSandbox();
		const temp = sessionTemp.get();
		if (temp) rmSync(temp, { recursive: true, force: true });
		sessionTemp.set(undefined);
	});

	pi.on("tool_call", async (event): Promise<ToolCallEventResult | undefined> => {
		const status = sandboxStatus();
		if (status.kind === "off") return undefined;
		if (
			status.kind === "unavailable" &&
			(runtimeTools.has(event.toolName) || (!filePolicy && policyOnlyTools.has(event.toolName)))
		) {
			return { block: true, reason: `Sandbox cannot run: ${status.reason}.` };
		}
		if (event.toolName === "powershell" && !globalSettingsUnreadable) {
			return { block: true, reason: "The sandbox is on and powershell does not run inside it; use bash." };
		}
		if (event.toolName === "bash" && !sandboxWraps()) {
			return {
				block: true,
				reason:
					"The sandbox is on but bluclawd's bash, which runs inside it, is not loaded; enable bluclawd's background-bash extension.",
			};
		}
		return undefined;
	});
}

const sandboxExtension: InlineExtension = { name: "sandbox", factory };
export default timed("sandbox", sandboxExtension.factory);
