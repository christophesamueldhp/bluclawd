import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, parseArgs, SettingsManager } from "@earendil-works/pi-coding-agent";

const RUN_REPLACEMENTS = new Set([
	"background-bash",
	"checkpoints",
	"memory",
	"permissions",
	"prompt-assist",
	"remote",
	"sandbox",
	"subagents",
	"tmux-launch",
]);
const OWN_EXTENSIONS = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const BUILTINS = ["codemode", "llama.cpp", "mcp", "tool-search"];

function inheritedExtension(path: string): boolean {
	if (path === "builtin:codemode") return false;
	const match = /^(.*)\/ext\/([^/]+)(?:\/(?:index|rpc-child|pane-child|nested-orchestrator)\.[cm]?[jt]s)?$/.exec(path);
	if (!match || !RUN_REPLACEMENTS.has(match[2])) return true;
	if (join(match[1], "ext") === OWN_EXTENSIONS) return false;
	try {
		const manifest: unknown = JSON.parse(readFileSync(join(match[1], "package.json"), "utf8"));
		return !(manifest && typeof manifest === "object" && "name" in manifest && manifest.name === "bluclawd");
	} catch {
		return true;
	}
}

export async function orchestratorExtensions(
	cwd: string,
	agentDir: string,
	projectTrusted: boolean,
): Promise<string[]> {
	const args = parseArgs(process.argv.slice(2));
	const packages = (cwd: string) =>
		new DefaultPackageManager({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
			builtinExtensions: BUILTINS,
		});
	const explicit = args.extensions?.length
		? (await packages(process.cwd()).resolveExtensionSources(args.extensions, { temporary: true })).extensions
		: [];
	const configured = args.noExtensions ? [] : (await packages(cwd).resolve(async () => "skip")).extensions;
	const paths = [...explicit, ...configured].flatMap(({ enabled, path }) => {
		if (!enabled || (args.noMcp && path === "builtin:mcp")) return [];
		if (path.startsWith("builtin:")) return [path];
		try {
			return [realpathSync(path)];
		} catch {
			return [];
		}
	});
	return [...new Set(paths)].filter(inheritedExtension);
}
