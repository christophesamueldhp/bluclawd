import { lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { workingDirectoryFoldsCase } from "../permissions/rules.ts";
import { realPathOfExistingPrefix } from "./config.ts";
import type { SandboxRelease } from "./releases.ts";

const projectPatterns = [".env*", "*.pem", "*.key"];
const envTemplates = [".env.example", ".env.sample", ".env.template"];
export const HOME_SECRETS = [".ssh", ".aws", ".config/gh", ".npmrc"] as const;
const projectMatchers = projectPatterns.map((pattern) => new RegExp(globToRegex(pattern), "s"));

export function projectSecretName(name: string): boolean {
	return !envTemplates.includes(name) && projectMatchers.some((matcher) => matcher.test(name));
}

export function canReleaseProjectSecret(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	return !info || info.isFile();
}

type Filesystem = SandboxRuntimeConfig["filesystem"];
const literal = (path: string): { path: string; literal: true } => ({ path, literal: true });

export function defaultSecrets(cwd: string, home: string, enabled: boolean, releases: readonly SandboxRelease[]) {
	const root = realPathOfExistingPrefix(resolve(cwd));
	const foldCase = workingDirectoryFoldsCase(cwd);
	const normalize = (name: string) => (foldCase ? name.toLowerCase() : name);
	const projectSecret = (name: string) => projectSecretName(normalize(name));
	const projectRoots = [...new Set([normalize(resolve(cwd)), normalize(root)])];
	const fixedPaths = HOME_SECRETS.filter(
		(name) => !releases.some((release) => release.kind === "home-secret" && release.name === name),
	).map((name) => ({ path: join(home, name), target: `~/${name}` }));
	const releasedFiles = new Set(
		releases.flatMap((release) => (release.kind === "project-secret" ? [release.path] : [])),
	);
	const releasedNames = new Set([...releasedFiles].map(normalize));
	const projectGlob = (pattern: string) => join(root, "**", pattern);
	const caseGlob = (pattern: string) =>
		foldCase ? pattern.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`) : pattern;
	const envPrefixes = foldCase ? [".env", ".enV", ".eNv", ".eNV", ".Env", ".EnV", ".ENv", ".ENV"] : [".env"];
	const macDeny = projectPatterns.map((pattern) => projectGlob(caseGlob(pattern)));
	const macAllow = envPrefixes.flatMap((prefix) =>
		envTemplates.map((name) => projectGlob(prefix + caseGlob(name.slice(".env".length)))),
	);
	const fixedSpellings = fixedPaths.flatMap(({ path, target }) =>
		[normalize(path), normalize(realPathOfExistingPrefix(path))].map((name) => ({ name, target })),
	);
	const targetFor = (path: string): string | undefined => {
		if (!enabled) return undefined;
		const spelling = normalize(path);
		const fixed = fixedSpellings.find(({ name }) => spelling === name || spelling.startsWith(`${name}${sep}`));
		if (fixed) return fixed.target;
		for (const root of projectRoots) {
			const child = relative(root, spelling);
			if (child === ".." || child.startsWith(`..${sep}`)) continue;
			const components = child.split(sep);
			const index = components.findIndex(projectSecret);
			if (index === -1) continue;
			const parts = path.split(sep).slice(-components.length);
			const target = parts.slice(0, index + 1).join(sep);
			if (parts.length === index + 1 && releasedNames.has(child) && canReleaseProjectSecret(path)) continue;
			return /\s|^"/.test(target) ? JSON.stringify(target) : target;
		}
		return undefined;
	};

	function commandFilesystem(
		filesystem: Filesystem,
		platform: NodeJS.Platform,
		canRead: (path: string) => boolean,
		signal?: AbortSignal,
	): Filesystem {
		if (!enabled || filesystem.disabled) return filesystem;
		const paths = fixedPaths.map(({ path }) => literal(path));
		signal?.throwIfAborted();
		if (platform === "darwin") {
			const released = [...releasedFiles]
				.map((file) => join(root, file))
				.filter((path) => {
					return (
						canReleaseProjectSecret(path) &&
						normalize(realPathOfExistingPrefix(path)) === normalize(path) &&
						canRead(path)
					);
				});
			return {
				...filesystem,
				denyRead: [
					...filesystem.denyRead,
					...paths,
					...macDeny,
					// Seatbelt's literal allow matches descendants if a released file becomes a directory.
					...released.map((path) => `${path.replace(/[?*[]/g, (char) => `[${char}]`)}/?*`),
				],
				allowRead: [...(filesystem.allowRead ?? []), ...macAllow, ...released.map(literal)],
			};
		}
		const directories = [root];
		for (const directory of directories) {
			signal?.throwIfAborted();
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);
				if (projectSecret(entry.name)) {
					if (!entry.isFile() || !releasedNames.has(normalize(relative(root, path)))) paths.push(literal(path));
				} else if (entry.isDirectory()) directories.push(path);
			}
		}
		return {
			...filesystem,
			denyRead: [...filesystem.denyRead, ...paths],
		};
	}

	return { targetFor, commandFilesystem };
}
