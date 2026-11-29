import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FilesystemPathEntry } from "@anthropic-ai/sandbox-runtime";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeHelperPath } from "../daemon/run-members.ts";
import { BackgroundJobRegistry } from "../ext/background-bash/background-bash.ts";
import { pathRule } from "../ext/permissions/rules.ts";
import {
	agentDirs,
	checkRuntimeConfig,
	globalSandboxSetting,
	ownAndDefaultServerDirs,
	parseSandbox,
	runtimeConfig,
	swappableLinks,
} from "../ext/sandbox/config.ts";

const none = {
	allowedDomains: [],
	allowWrite: [],
	denyRead: [],
	denyWrite: [],
	denyUnixSockets: [],
	credentialFiles: [],
	written: {},
};

const projectDenies = [".pi", ".agents", ".git/hooks", ".git/config", ".vscode", ".idea", ".claude", ".mcp.json"].map(
	(path) => ({ path: `/proj/${path}`, literal: true }),
);

const taskOutputDeny = { path: "/home/u/.bluclawd-task-output", literal: true };

const covers = (file: string | undefined, dirs: FilesystemPathEntry[]) =>
	dirs.some((dir) => file?.startsWith(`${typeof dir === "string" ? dir : dir.path}/`));

it("keeps default task output in a write-denied directory outside the project and temp roots", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-task-output-")));
	const home = join(root, "home");
	const cwd = join(root, "project");
	const tmp = join(root, "temp");
	mkdirSync(home);
	vi.stubEnv("HOME", home);
	const registry = new BackgroundJobRegistry();
	try {
		const job = registry.start({ command: "status", cwd, exec: async () => ({ exitCode: 0 }) });
		const config = runtimeConfig(none, [], cwd, home, tmp, [], []);
		expect(covers(job.outputFile, [home])).toBe(true);
		expect(covers(job.outputFile, config.filesystem.allowWrite)).toBe(false);
		expect(covers(job.outputFile, config.filesystem.denyWrite)).toBe(true);
		expect(covers(job.outputFile, config.filesystem.denyRead)).toBe(false);
		await expect.poll(() => registry.get(job.id)?.exit?.code).toBe(0);
	} finally {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

describe("the reaper helper", () => {
	it("is compiled where the sandbox denies writes, so no sandboxed command can replace it", () => {
		const { path } = nativeHelperPath("reaper", getAgentDir());
		const config = runtimeConfig(none, [], "/proj", "/home/u", "/tmp/x", [], agentDirs());
		expect(covers(path, config.filesystem.allowWrite)).toBe(false);
		expect(covers(path, config.filesystem.denyWrite)).toBe(true);
	});
});

describe("pathRule", () => {
	it("reads Read, Edit and Write rules with a path, any case", () => {
		expect(pathRule("Read(**/.env*)")).toEqual({ verb: "Read", path: "**/.env*" });
		expect(pathRule("edit(~/.ssh/**)")).toEqual({ verb: "Edit", path: "~/.ssh/**" });
		expect(pathRule("Write")).toEqual({ verb: "Write", path: "**" });
		expect(pathRule("Bash(rm *)")).toBeUndefined();
		expect(pathRule("mcp__github")).toBeUndefined();
	});
});

describe("swappableLinks", () => {
	const { home, spellings } = linkedAgentDir();
	afterAll(() => rmSync(home, { recursive: true, force: true }));

	it("names each symlink on the way that lies where commands may write", () => {
		expect(swappableLinks(spellings, [home])).toEqual([join(home, ".pi"), join(home, "dotfiles/pi")]);
		expect(swappableLinks(spellings, [join(home, "dotfiles")])).toEqual([join(home, "dotfiles/pi")]);
	});

	it("compares by real path, whatever spelling the writable directory has", () => {
		const alias = join(realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-sandbox-alias-"))), "home");
		symlinkSync(home, alias);
		try {
			expect(swappableLinks(spellings, [alias])).toEqual([join(home, ".pi"), join(home, "dotfiles/pi")]);
		} finally {
			rmSync(dirname(alias), { recursive: true, force: true });
		}
	});

	it("names none where no link lies in a writable directory", () => {
		expect(swappableLinks(spellings, [join(home, "elsewhere"), "/nowhere"])).toEqual([]);
		expect(swappableLinks([join(home, "elsewhere/pi/agent")], [home])).toEqual([]);
	});
});

/** `home/.pi` links to `home/dotfiles/pi`, which links to `home/elsewhere/pi`, where pi's agent directory is. */
function linkedAgentDir(): { home: string; spellings: string[] } {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-sandbox-links-")));
	mkdirSync(join(home, "elsewhere/pi/agent"), { recursive: true });
	mkdirSync(join(home, "dotfiles"));
	symlinkSync(join(home, "elsewhere/pi"), join(home, "dotfiles/pi"));
	symlinkSync(join(home, "dotfiles/pi"), join(home, ".pi"));
	const spellings = ["/.pi/agent", "/dotfiles/pi/agent", "/elsewhere/pi/agent"].map((path) => home + path);
	return { home, spellings };
}

describe("parseSandbox", () => {
	it("accepts a boolean default-secret switch and rejects other values", () => {
		expect(parseSandbox({ enabled: true, defaultSecrets: false })).toMatchObject({
			kind: "on",
			settings: { defaultSecrets: false },
		});
		expect(parseSandbox({ enabled: true, defaultSecrets: "false" })).toMatchObject({
			kind: "invalid",
			reason: expect.stringContaining("sandbox.defaultSecrets"),
		});
	});

	it("is off when absent or not enabled", () => {
		expect(parseSandbox(undefined)).toEqual({ kind: "off" });
		expect(parseSandbox({})).toEqual({ kind: "off" });
		expect(parseSandbox({ enabled: false, network: "junk" })).toEqual({ kind: "off" });
	});

	it("is on with its lists, missing ones empty", () => {
		expect(parseSandbox({ enabled: true, network: { allowedDomains: ["github.com"] } })).toEqual({
			kind: "on",
			settings: {
				...none,
				allowedDomains: ["github.com"],
				written: { network: { allowedDomains: ["github.com"] } },
			},
		});
	});

	it("carries the Unix-socket denies and credential files it checked", () => {
		const setting = parseSandbox({
			enabled: true,
			network: { denyUnixSockets: ["/var/run/other"] },
			credentials: { files: [{ path: "~/.aws/credentials", mode: "deny" }] },
		});
		expect(setting).toMatchObject({
			kind: "on",
			settings: {
				denyUnixSockets: ["/var/run/other"],
				credentialFiles: [{ path: "~/.aws/credentials", mode: "deny" }],
			},
		});
	});

	it("names what is wrong, so a typo never switches the sandbox off", () => {
		expect(parseSandbox("yes")).toEqual({ kind: "invalid", reason: "sandbox is not an object" });
		expect(parseSandbox({ enabled: "yes" })).toEqual({
			kind: "invalid",
			reason: "sandbox.enabled is not true or false",
		});
		expect(parseSandbox({ enabled: true, filesystem: [] })).toEqual({
			kind: "invalid",
			reason: "sandbox.filesystem is not an object",
		});
		expect(parseSandbox({ enabled: true, filesystem: { denyRead: [".env", 3] } })).toEqual({
			kind: "invalid",
			reason: "sandbox.filesystem.denyRead is not a list of strings",
		});
	});
});

describe("globalSandboxSetting", () => {
	it("reads global settings only", () => {
		const sm = {
			getGlobalSettings: () => ({}),
			getProjectSettings: () => ({ sandbox: { enabled: true } }),
		} as unknown as SettingsManager;
		expect(globalSandboxSetting(sm)).toEqual({ kind: "off" });
	});

	it("does not release a protected path listed in project settings", () => {
		const global = { sandbox: { enabled: true, filesystem: { allowWrite: ["."] } } };
		const project = { sandbox: { filesystem: { allowWrite: [".agents", ".vscode"] } } };
		const sm = SettingsManager.fromStorage(
			{ withLock: (scope, read) => read(JSON.stringify(scope === "global" ? global : project)) },
			{ projectTrusted: true },
		);
		const setting = globalSandboxSetting(sm);
		if (setting.kind !== "on") throw new Error(setting.kind);
		const config = runtimeConfig(setting.settings, [], "/proj", "/home/u", "/tmp/x", [], []);
		expect(config.filesystem.denyWrite).toEqual([...projectDenies, taskOutputDeny]);
		expect(config.filesystem.releaseMandatoryWriteDenies).toEqual([]);
	});
});

describe("runtimeConfig", () => {
	const cwd = "/proj";
	const home = "/home/u";
	const tmp = "/tmp/x";

	it("denies reading what Read rules deny, anchored at absolute paths", () => {
		const config = runtimeConfig(
			none,
			["Read(**/.env*)", "Read(~/.ssh/**)", "Read(//etc/hosts)", "Read(/drafts/**)", "Read(*.txt)"],
			cwd,
			home,
			tmp,
			[],
			[],
		);
		expect(config.filesystem.denyRead).toEqual([
			"/proj/**/.env*",
			"/home/u/.ssh/**",
			"/etc/hosts",
			"/proj/drafts/**",
			"/proj/*.txt",
		]);
	});

	it("drops a trailing separator, which srt refuses on a deny glob", async () => {
		const config = runtimeConfig(none, ["Read(**/secrets/)", "Read(~/)", "Edit(//)"], cwd, home, tmp, [], []);
		expect(config.filesystem.denyRead).toEqual(["/proj/**/secrets", "/home/u"]);
		expect(config.filesystem.denyWrite).toEqual(["/", ...projectDenies, taskOutputDeny]);
		expect(typeof (await checkRuntimeConfig(config))).toBe("object");
	});

	it("denies writing what Edit and Write rules deny, and ignores other rules", () => {
		const config = runtimeConfig(
			none,
			["Edit(.git/**)", "Write(**/.env*)", "Bash(rm *)", "WebFetch"],
			cwd,
			home,
			tmp,
			[],
			[],
		);
		expect(config.filesystem.denyWrite).toEqual([
			"/proj/.git/**",
			"/proj/**/.env*",
			...projectDenies,
			taskOutputDeny,
		]);
		expect(config.filesystem.denyRead).toEqual([]);
	});

	it("writes to the project and temp, plus allowWrite; adds the settings' own lists once", () => {
		const config = runtimeConfig(
			{
				...none,
				allowedDomains: ["github.com"],
				allowWrite: ["~/.npm", "/Volumes/x"],
				denyRead: ["~/**/.env*", "~/**/.env*"],
				denyWrite: ["/etc"],
			},
			["Read(~/**/.env*)"],
			cwd,
			home,
			tmp,
			[],
			[],
		);
		expect(config).toEqual({
			credentials: { files: [] },
			network: { allowedDomains: ["github.com"], deniedDomains: [], denyUnixSockets: [] },
			filesystem: {
				releaseMandatoryWriteDenies: [],
				denyRead: ["/home/u/**/.env*"],
				allowWrite: ["/proj", "/tmp/x", "/home/u/.npm", "/Volumes/x"],
				denyWrite: ["/etc", ...projectDenies, taskOutputDeny],
			},
		});
	});

	it("derives the runtime's release list only from exact global allowWrite entries", async () => {
		const setting = parseSandbox({
			enabled: true,
			filesystem: {
				allowWrite: ["/proj/.idea/", "./.claude", ".vscode/settings.json", "/other/.mcp.json", "."],
				releaseMandatoryWriteDenies: [".git/config"],
			},
		});
		if (setting.kind !== "on") throw new Error(setting.kind);
		const config = runtimeConfig(setting.settings, [], cwd, home, tmp, [], []);
		expect(await checkRuntimeConfig(config)).toMatchObject({
			filesystem: { releaseMandatoryWriteDenies: [".idea", ".claude/commands", ".claude/agents"] },
		});
	});
});

describe("bluclawd's server directories", () => {
	it("are denied as credentials, after the user's own, which stay as written", async () => {
		const setting = parseSandbox({
			enabled: true,
			credentials: {
				envVars: [{ name: "API_TOKEN", mode: "deny" }],
				files: [{ path: "~/.aws/credentials", mode: "deny" }],
			},
		});
		if (setting.kind !== "on") throw new Error(setting.kind);
		const config = runtimeConfig(
			setting.settings,
			[],
			"/proj",
			"/home/u",
			"/tmp/x",
			["/srv/private", "/home/u/.pi/server"],
			[],
		);
		expect(config.credentials).toEqual({
			envVars: [{ name: "API_TOKEN", mode: "deny" }],
			files: [
				{ path: "~/.aws/credentials", mode: "deny" },
				{ path: "/srv/private", mode: "deny" },
				{ path: "/home/u/.pi/server", mode: "deny" },
			],
		});
		expect(typeof (await checkRuntimeConfig(config))).toBe("object");
	});

	it("are denied with no credentials setting at all", () => {
		expect(runtimeConfig(none, [], "/proj", "/home/u", "/tmp/x", ["/home/u/.pi/server"], []).credentials).toEqual({
			files: [{ path: "/home/u/.pi/server", mode: "deny" }],
		});
	});

	it("have their Unix sockets denied after the user's own denied directories, which no setting drops", async () => {
		const dirs = ["/srv/private", "/home/u/.pi/server"];
		for (const [written, denied] of [
			[{}, dirs],
			[{ denyUnixSockets: [] }, dirs],
			[{ denyUnixSockets: ["/var/run/other", "/srv/private"] }, ["/var/run/other", ...dirs]],
		] as const) {
			const setting = parseSandbox({ enabled: true, network: { allowAllUnixSockets: true, ...written } });
			if (setting.kind !== "on") throw new Error(setting.kind);
			const config = runtimeConfig(setting.settings, [], "/proj", "/home/u", "/tmp/x", dirs, []);
			expect(config.network).toMatchObject({ allowAllUnixSockets: true, denyUnixSockets: denied });
			expect(typeof (await checkRuntimeConfig(config))).toBe("object");
		}
		expect(parseSandbox({ enabled: true, network: { denyUnixSockets: "/srv" } })).toEqual({
			kind: "invalid",
			reason: "sandbox.network.denyUnixSockets is not a list of strings",
		});
	});

	it("leave a credentials setting that is not one refused, so the sandbox does not start", () => {
		expect(parseSandbox({ enabled: true, credentials: "junk" })).toEqual({
			kind: "invalid",
			reason: "sandbox.credentials is not an object",
		});
		for (const files of ["x", null]) {
			expect(parseSandbox({ enabled: true, credentials: { files } })).toEqual({
				kind: "invalid",
				reason: "sandbox.credentials.files is not a list",
			});
		}
	});

	describe("as this pi resolves them", () => {
		let root: string;
		beforeEach(() => {
			root = mkdtempSync(join(tmpdir(), "bluclawd-server-dirs-"));
		});
		afterEach(() => rmSync(root, { recursive: true, force: true }));

		it("are the default one alone, by real path, even before it exists", () => {
			const real = join(realpathSync(root), "home");
			mkdirSync(real);
			symlinkSync(real, join(root, "home-link"));
			vi.stubEnv("HOME", join(root, "home-link"));
			vi.stubEnv("PI_SERVER_DIR", "");
			vi.stubEnv("PI_CONFIG_DIR", "");
			expect(ownAndDefaultServerDirs()).toEqual([join(real, ".pi", "server")]);
		});

		it("are a private PI_SERVER_DIR and the default one, each by real path", () => {
			const home = realpathSync(root);
			mkdirSync(join(home, "real"));
			symlinkSync(join(home, "real"), join(home, "link"));
			vi.stubEnv("HOME", home);
			vi.stubEnv("PI_SERVER_DIR", join(root, "link", "private", "server"));
			expect(ownAndDefaultServerDirs()).toEqual([
				join(home, "real", "private", "server"),
				join(home, ".pi", "server"),
			]);
		});

		it("are the PI_CONFIG_DIR's server directory and the default one", () => {
			const home = realpathSync(root);
			vi.stubEnv("HOME", home);
			vi.stubEnv("PI_SERVER_DIR", "");
			vi.stubEnv("PI_CONFIG_DIR", join(home, "config"));
			expect(ownAndDefaultServerDirs()).toEqual([join(home, "config", "server"), join(home, ".pi", "server")]);
		});
	});
});

describe("srt's own settings", () => {
	const written = {
		credentials: { envVars: [{ name: "API_TOKEN", mode: "deny" }] },
		network: { allowedDomains: ["github.com"], deniedDomains: ["*:22"], strictAllowlist: true },
		filesystem: { allowRead: ["~/.ssh/known_hosts"], denyRead: ["~/.ssh"] },
	};
	const setting = parseSandbox({ enabled: true, ...written });
	const config =
		setting.kind === "on"
			? runtimeConfig(setting.settings, ["Read(**/.env*)"], "/proj", "/home/u", "/tmp/x", [], [])
			: undefined;

	it("reach the config as written, around bluclawd's own lists", () => {
		expect(config).toEqual({
			credentials: { envVars: [{ name: "API_TOKEN", mode: "deny" }], files: [] },
			network: {
				allowedDomains: ["github.com"],
				deniedDomains: ["*:22"],
				strictAllowlist: true,
				denyUnixSockets: [],
			},
			filesystem: {
				releaseMandatoryWriteDenies: [],
				allowRead: ["~/.ssh/known_hosts"],
				denyRead: ["/proj/**/.env*", "/home/u/.ssh"],
				allowWrite: ["/proj", "/tmp/x"],
				denyWrite: [...projectDenies, taskOutputDeny],
			},
		});
	});

	it("pass srt's schema", async () => {
		expect(await checkRuntimeConfig(config!)).toEqual(config);
	});

	it("name a value srt refuses, or a key it does not know", async () => {
		const base = runtimeConfig(none, [], "/proj", "/home/u", "/tmp/x", [], []);
		expect(await checkRuntimeConfig({ ...base, credentials: { envVars: [{ name: "X", mode: "hide" }] } })).toContain(
			"sandbox.credentials.envVars.0.mode",
		);
		expect(
			await checkRuntimeConfig({ ...base, credential: {}, network: { ...base.network, deniedDomain: ["x.com"] } }),
		).toBe("sandbox.network.deniedDomain, sandbox.credential is not a sandbox setting");
	});
});
