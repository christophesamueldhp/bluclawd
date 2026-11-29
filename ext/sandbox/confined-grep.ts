import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	createGrepToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	type GrepToolDetails,
	getAgentDir,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import { resolveToCwd } from "../_shared/path-resolve.ts";
import { createSearchIgnoreFilter, inGitWorktree } from "./gitignore.ts";
import type { runSandboxCommand } from "./runtime.ts";
import { searchToolText } from "./search-settings.ts";

type GrepDefinition = ReturnType<typeof createGrepToolDefinition>;
const piToolsManager = new URL("./utils/tools-manager.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href;
const runProcess = promisify(execFile);
const systemToolPath = "/usr/bin:/bin";
const rgBinary = process.platform === "win32" ? "rg.exe" : "rg";
type RgEvent = { kind: "summary" } | { kind: "match" | "context"; file: string; number: number; text: string };
const noMatches: Awaited<ReturnType<GrepDefinition["execute"]>> = {
	content: [{ type: "text", text: "No matches found" }],
	details: undefined,
};

async function isExecutable(path: string): Promise<boolean> {
	try {
		await access(path, constants.X_OK);
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

async function ripgrepOnPath(path: string, cwd: string): Promise<string | undefined> {
	for (const entry of path.split(delimiter)) {
		const candidate = resolve(cwd, entry, rgBinary);
		if (await isExecutable(candidate)) return candidate;
	}
}

async function confinedRipgrep(
	cwd: string,
	readablePath: (path: string) => string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const managed = async (path: string) => {
		try {
			const resolved = readablePath(path);
			return (await isExecutable(resolved)) ? resolved : undefined;
		} catch {
			return undefined;
		}
	};
	const installed =
		(await managed(join(getAgentDir(), "bin", rgBinary))) ??
		(await ripgrepOnPath(process.env.PATH ?? systemToolPath, cwd));
	if (installed) return installed;
	const { stdout } = await runProcess(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'const { ensureTool } = await import(process.argv[1]); process.stdout.write((await ensureTool("rg")) ?? "");',
			piToolsManager,
		],
		{ cwd: "/", env: { ...process.env, PATH: systemToolPath }, signal },
	);
	const provisioned = stdout.trim();
	if (!provisioned) return undefined;
	return provisioned === "rg" ? ripgrepOnPath(systemToolPath, "/") : managed(provisioned);
}

async function unconfinedRipgrep(): Promise<string | undefined> {
	const { ensureTool }: { ensureTool(tool: "rg"): Promise<string | undefined> } = await import(piToolsManager);
	return ensureTool("rg");
}

function rgText(data: unknown): string {
	if (!data || typeof data !== "object") return "";
	if ("text" in data && typeof data.text === "string") return data.text;
	if ("bytes" in data && typeof data.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf8");
	return "";
}

function rgLine(line: string): RgEvent | undefined {
	const event: unknown = JSON.parse(line);
	if (!event || typeof event !== "object" || !("type" in event)) return undefined;
	if (event.type === "summary") return { kind: "summary" };
	if (event.type !== "match" && event.type !== "context") return undefined;
	if (!("data" in event) || !event.data || typeof event.data !== "object") return undefined;
	const { data } = event;
	if (!("path" in data) || !("lines" in data) || !("line_number" in data) || typeof data.line_number !== "number") {
		return undefined;
	}
	const file = rgText(data.path);
	return file ? { kind: event.type, file, number: data.line_number, text: rgText(data.lines) } : undefined;
}

export function createSearchGrep({
	cwd,
	respectGitignore,
	runCommand,
	readablePath,
	canRead = () => true,
}: {
	cwd: string;
	respectGitignore: boolean;
	runCommand: typeof runSandboxCommand;
	readablePath?: (path: string) => string;
	canRead?: (path: string) => boolean;
}): GrepDefinition {
	const stock = createGrepToolDefinition(cwd);
	return {
		...stock,
		...searchToolText(stock),
		async execute(_id, { pattern, path, glob, ignoreCase, literal, context, limit }, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Operation aborted");
			const requested = resolveToCwd(path || ".", ctx?.cwd || cwd);
			const searchPath = readablePath ? readablePath(requested) : requested;
			const isDirectory = await stat(searchPath)
				.then((info) => info.isDirectory())
				.catch(() => {
					throw new Error(`Path not found: ${requested}`);
				});
			const ignored = respectGitignore ? createSearchIgnoreFilter(canRead, [".gitignore"]) : undefined;
			if (ignored?.(requested, isDirectory)) return noMatches;
			const commandCwd = isDirectory ? searchPath : cwd;
			const rg = readablePath ? await confinedRipgrep(commandCwd, readablePath, signal) : await unconfinedRipgrep();
			if (!rg) throw new Error("ripgrep (rg) is not available");
			const contextLines = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
			const matchLimit = Math.max(1, Math.floor(limit ?? 100));
			const args = ["--no-config", "--no-messages", "--json", "--line-number", "--color=never", "--hidden"];
			if (!respectGitignore) args.push("--no-ignore-vcs");
			else if (!inGitWorktree(isDirectory ? searchPath : dirname(searchPath))) args.push("--no-require-git");
			if (ignoreCase) args.push("--ignore-case");
			if (literal) args.push("--fixed-strings");
			if (glob) args.push("--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
			if (contextLines > 0) args.push("--context", String(contextLines));
			args.push("--", pattern, isDirectory ? "." : searchPath);

			const output: string[] = [];
			let bytes = 0;
			let lines = 0;
			let matches = 0;
			let lastMatchFile = "";
			let contextEnd = 0;
			let limited = false;
			let searched = false;
			const ignoredFiles = new Map<string, boolean>();
			const details: GrepToolDetails = {};
			const result = await runCommand([rg, ...args], commandCwd, undefined, {
				signal,
				onLine(raw) {
					let event: ReturnType<typeof rgLine>;
					try {
						event = rgLine(raw);
					} catch {
						return true;
					}
					if (!event) return true;
					if (event.kind === "summary") {
						searched = true;
						return true;
					}
					if (ignored && isDirectory) {
						let skip = ignoredFiles.get(event.file);
						if (skip === undefined) {
							skip = ignored(resolve(requested, event.file), false);
							ignoredFiles.set(event.file, skip);
						}
						if (skip) return true;
					}
					const capped = matches >= matchLimit;
					const trailing = event.file === lastMatchFile && event.number <= contextEnd;
					if (capped && event.kind === "match") limited = true;
					if (!capped || trailing) {
						const path = isDirectory
							? relative(searchPath, resolve(searchPath, event.file))
							: basename(requested);
						const { text, wasTruncated } = truncateLine(event.text.replace(/\r?\n?$/, ""));
						if (wasTruncated) details.linesTruncated = true;
						const separator = !capped && event.kind === "match" ? ":" : "-";
						const line = `${path.replaceAll("\\", "/")}${separator}${event.number}${separator} ${text}`;
						if (bytes - 1 <= DEFAULT_MAX_BYTES) output.push(line);
						bytes += Buffer.byteLength(line) + 1;
						lines++;
					}
					if (!capped && event.kind === "match") {
						matches++;
						lastMatchFile = event.file;
						contextEnd = event.number + contextLines;
					}
					return !limited || (trailing && event.number < contextEnd);
				},
			});
			if (result.exitCode === 127) throw new Error("ripgrep (rg) is not available");
			if (result.exitCode !== 0 && result.exitCode !== 1 && !(result.exitCode === 2 && searched)) {
				throw new Error(result.stderr || `ripgrep exited with code ${result.exitCode}`);
			}
			if (matches === 0) return noMatches;

			const truncation = truncateHead(output.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			const notices: string[] = [];
			if (limited) {
				details.matchLimitReached = matchLimit;
				notices.push(
					`${matchLimit} matches limit reached. Use limit=${matchLimit * 2} for more, or refine pattern`,
				);
			}
			if (truncation.truncated) {
				details.truncation = { ...truncation, totalLines: lines, totalBytes: bytes - 1 };
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
			}
			if (details.linesTruncated) notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
			const text = notices.length ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content;
			return { content: [{ type: "text", text }], details: notices.length ? details : undefined };
		},
	};
}
