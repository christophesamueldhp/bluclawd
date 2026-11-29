import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";

interface IgnoreMatcher {
	add(patterns: string): IgnoreMatcher;
	test(path: string): { ignored: boolean; unignored: boolean };
}

// Resolve pi's own gitignore parser even when its dependencies are installed outside the extension.
const createIgnore: (options: { ignorecase: boolean }) => IgnoreMatcher = createRequire(
	import.meta.resolve("@earendil-works/pi-coding-agent"),
)("ignore");

type Rules = readonly { directory: string; matcher: IgnoreMatcher }[];

export function inGitWorktree(directory: string): boolean {
	for (let current = directory; ; current = dirname(current)) {
		if (existsSync(join(current, ".git"))) return true;
		if (dirname(current) === current) return false;
	}
}

function readIgnoreFile(path: string): string | undefined {
	try {
		if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) return readFileSync(path, "utf8");
	} catch {}
	return undefined;
}

function matches(rules: Rules, path: string, isDirectory: boolean): boolean {
	let ignored = false;
	for (const { directory, matcher } of rules) {
		const name = relative(directory, path).split(sep).join("/");
		const result = matcher.test(isDirectory ? `${name}/` : name);
		if (result.ignored || result.unignored) ignored = result.ignored;
	}
	return ignored;
}

export function createGitignoreFilter(canRead: (path: string) => boolean) {
	const directories = new Map<string, { rules: Rules; ignored: boolean }>();
	function scope(directory: string): { rules: Rules; ignored: boolean } {
		const cached = directories.get(directory);
		if (cached) return cached;
		const parent = dirname(directory);
		const inherited = parent === directory ? { rules: [], ignored: false } : scope(parent);
		const ignored = inherited.ignored || matches(inherited.rules, directory, true);
		let rules = inherited.rules;
		if (!ignored) {
			if (existsSync(join(directory, ".git"))) rules = [];
			const path = join(directory, ".gitignore");
			const contents = canRead(path) ? readIgnoreFile(path) : undefined;
			if (contents) {
				const matcher = createIgnore({ ignorecase: false }).add(contents);
				rules = [...rules, { directory, matcher }];
			}
		}
		const result = { rules, ignored };
		directories.set(directory, result);
		return result;
	}

	return (path: string, isDirectory: boolean): boolean => {
		const parent = dirname(path);
		if (parent === path) return false;
		const { rules, ignored } = scope(parent);
		return ignored || matches(rules, path, isDirectory);
	};
}
