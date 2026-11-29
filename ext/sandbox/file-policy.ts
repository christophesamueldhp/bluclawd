import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { FilesystemPathEntry } from "@anthropic-ai/sandbox-runtime";
import { denyGlobRegex, globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import {
	containsGlobChars,
	normalizePathForSandbox,
	removeTrailingGlobSuffix,
} from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { pathRule, pathRulePatterns, workingDirectoryFoldsCase } from "../permissions/rules.ts";
import { realPathOfExistingPrefix, type SandboxProfileName, type UncheckedRuntimeConfig } from "./config.ts";
import { sandboxPath } from "./confinement-config.ts";

type Access = "read" | "list" | "write";
type Matches = (path: string) => boolean;

function pathEntries(value: unknown): FilesystemPathEntry[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap<FilesystemPathEntry>((entry: unknown) => {
		if (typeof entry === "string") return [entry];
		if (
			entry &&
			typeof entry === "object" &&
			"path" in entry &&
			typeof entry.path === "string" &&
			"literal" in entry &&
			entry.literal === true
		) {
			return [{ path: entry.path, literal: true }];
		}
		return [];
	});
}

export function createFilePolicy({
	config,
	cwd,
	home,
	credentialPaths,
	credentialFiles,
	denyRules,
	protectedPaths,
	profile,
	defaultSecret,
}: {
	config: UncheckedRuntimeConfig;
	cwd: string;
	home: string;
	credentialPaths: readonly string[];
	credentialFiles: readonly unknown[];
	denyRules: readonly string[];
	protectedPaths: readonly string[];
	profile: SandboxProfileName;
	defaultSecret: (path: string) => string | undefined;
}) {
	if (config.filesystem.disabled === true) return (_access: Access, _path: string, _resolved?: string) => undefined;
	const fold = workingDirectoryFoldsCase(cwd);
	const flags = fold ? "isu" : "s";
	const normalized = (path: string) => (fold ? path.toLowerCase() : path);
	const contains = (root: string, path: string) => {
		const parent = normalized(root);
		const child = normalized(path);
		return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
	};

	function matcher(entry: FilesystemPathEntry): Matches {
		const path = typeof entry === "string" ? removeTrailingGlobSuffix(entry) : entry.path;
		const absolute = sandboxPath(path, cwd, home);
		if (typeof entry === "string" && containsGlobChars(path)) {
			const written = new RegExp(denyGlobRegex(absolute), flags);
			const canonical = new RegExp(denyGlobRegex(normalizePathForSandbox(absolute)), flags);
			return (candidate) => written.test(candidate) || canonical.test(candidate);
		}
		const name = resolve(absolute);
		const canonical = realPathOfExistingPrefix(name);
		return (candidate) => contains(name, candidate) || contains(canonical, candidate);
	}

	const rules = denyRules.flatMap((rule) => {
		const parsed = pathRule(rule);
		return parsed ? [{ rule, verb: parsed.verb, patterns: pathRulePatterns(parsed.path, cwd, home) }] : [];
	});
	const credentials = [
		...credentialPaths.map((path) => matcher({ path, literal: true })),
		...credentialFiles.flatMap((entry) =>
			entry &&
			typeof entry === "object" &&
			"path" in entry &&
			typeof entry.path === "string" &&
			"mode" in entry &&
			(entry.mode === "deny" || entry.mode === "mask")
				? [matcher(entry.path)]
				: [],
		),
	];
	const denyRead = config.filesystem.denyRead.map(matcher);
	const allowRead = pathEntries(config.filesystem.allowRead).map((entry) => {
		const spelling = typeof entry === "string" ? entry : entry.path;
		const path = sandboxPath(spelling, cwd, home);
		if (typeof entry === "string" && containsGlobChars(entry)) {
			const canonical = normalizePathForSandbox(path);
			const compile = process.platform === "linux" ? denyGlobRegex : globToRegex;
			const paths = [new RegExp(compile(path), flags), new RegExp(compile(canonical), flags)];
			return {
				name: canonical.replace(/\[[^\]]*\]|[*?]+/g, "x"),
				matches: (candidate: string) => paths.some((re) => re.test(candidate)),
			};
		}
		const name = join(realPathOfExistingPrefix(dirname(path)), basename(path));
		return { name, matches: (candidate: string) => contains(name, candidate) };
	});
	const denyWrite = config.filesystem.denyWrite.map(matcher);
	const allowWrite = config.filesystem.allowWrite.map((path) => {
		const root = profile === "custom" ? normalizePathForSandbox(path) : realPathOfExistingPrefix(path);
		return (candidate: string) => contains(root, candidate);
	});
	const protectedWrites = protectedPaths.map((path) => ({ path, matches: matcher({ path, literal: true }) }));

	return (access: Access, path: string, resolved = realPathOfExistingPrefix(path)): string | undefined => {
		const hits = (matches: Matches) => matches(path) || matches(resolved);
		const rule = rules.find(
			({ verb, patterns }) =>
				(access === "write" ? verb !== "Read" : verb === "Read") &&
				patterns.some((pattern) => hits((candidate) => pattern.test(candidate))),
		);
		if (rule) return `permission rule (deny): ${rule.rule}`;
		if (access !== "write" && credentials.some(hits)) return "credential file";
		const secret = access === "list" ? undefined : (defaultSecret(path) ?? defaultSecret(resolved));
		if (secret) return `default secret. The user can run /sandbox allow ${secret}`;
		if (access !== "write") {
			if (profile === "custom" && !allowRead.some(({ matches }) => matches(resolved))) {
				return "outside the custom profile's readable area";
			}
			if (
				denyRead.some(
					(denied) => hits(denied) && !allowRead.some(({ name, matches }) => denied(name) && matches(resolved)),
				)
			) {
				return "sandbox.filesystem.denyRead";
			}
			return undefined;
		}
		const protectedPath = protectedWrites.find(({ matches }) => hits(matches));
		if (protectedPath) {
			const name = relative(cwd, protectedPath.path);
			return `protected path ${name}. The user can run /sandbox allow ${name}`;
		}
		if (denyWrite.some(hits)) return "sandbox.filesystem.denyWrite";
		if (!allowWrite.some((allowed) => allowed(resolved))) return `outside the ${profile} profile's writable area`;
		return undefined;
	};
}
