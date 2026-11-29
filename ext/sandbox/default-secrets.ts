import { readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { workingDirectoryFoldsCase } from "../permissions/rules.ts";
import { realPathOfExistingPrefix } from "./config.ts";

const projectPatterns = [".env*", "*.pem", "*.key"];
const envTemplates = [".env.example", ".env.sample", ".env.template"];
const homeSecrets = [".ssh", ".aws", ".config/gh", ".npmrc"];
const projectMatchers = projectPatterns.map((pattern) => new RegExp(globToRegex(pattern), "s"));

type Filesystem = SandboxRuntimeConfig["filesystem"];
const literal = (path: string): { path: string; literal: true } => ({ path, literal: true });

export function defaultSecrets(cwd: string, home: string, enabled: boolean) {
	const root = realPathOfExistingPrefix(resolve(cwd));
	const foldCase = workingDirectoryFoldsCase(cwd);
	const normalize = (name: string) => (foldCase ? name.toLowerCase() : name);
	const projectSecret = (name: string) => {
		const spelling = normalize(name);
		return !envTemplates.includes(spelling) && projectMatchers.some((matcher) => matcher.test(spelling));
	};
	const projectRoots = [...new Set([normalize(resolve(cwd)), normalize(root)])];
	const fixedPaths = homeSecrets.map((name) => join(home, name));
	const projectGlob = (pattern: string) => join(root, "**", pattern);
	const caseGlob = (pattern: string) =>
		foldCase ? pattern.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`) : pattern;
	const envPrefixes = foldCase ? [".env", ".enV", ".eNv", ".eNV", ".Env", ".EnV", ".ENv", ".ENV"] : [".env"];
	const macDeny = projectPatterns.map((pattern) => projectGlob(caseGlob(pattern)));
	const macAllow = envPrefixes.flatMap((prefix) =>
		envTemplates.map((name) => projectGlob(prefix + caseGlob(name.slice(".env".length)))),
	);
	const fixedSpellings = fixedPaths.flatMap((path) => [normalize(path), normalize(realPathOfExistingPrefix(path))]);
	const matches = (path: string) => {
		if (!enabled) return false;
		const spelling = normalize(path);
		if (fixedSpellings.some((root) => spelling === root || spelling.startsWith(`${root}${sep}`))) return true;
		return projectRoots.some((root) => {
			const child = relative(root, spelling);
			return child !== ".." && !child.startsWith(`..${sep}`) && child.split(sep).some(projectSecret);
		});
	};

	function commandFilesystem(filesystem: Filesystem, platform: NodeJS.Platform, signal?: AbortSignal): Filesystem {
		if (!enabled || filesystem.disabled) return filesystem;
		const paths = fixedPaths.map(literal);
		signal?.throwIfAborted();
		if (platform === "darwin") {
			return {
				...filesystem,
				denyRead: [...filesystem.denyRead, ...paths, ...macDeny],
				allowRead: [...(filesystem.allowRead ?? []), ...macAllow],
			};
		}
		const directories = [root];
		for (const directory of directories) {
			signal?.throwIfAborted();
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);
				if (projectSecret(entry.name)) paths.push(literal(path));
				else if (entry.isDirectory()) directories.push(path);
			}
		}
		return {
			...filesystem,
			denyRead: [...filesystem.denyRead, ...paths],
		};
	}

	return { matches, commandFilesystem };
}
