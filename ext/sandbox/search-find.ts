import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join, matchesGlob } from "node:path";
import { createFindToolDefinition } from "@earendil-works/pi-coding-agent";
import { createGitignoreFilter } from "./gitignore.ts";
import { searchToolText } from "./search-settings.ts";

export function createSearchFind({
	cwd,
	respectGitignore,
	readablePath = (path: string) => path,
	visible = () => true,
}: {
	cwd: string;
	respectGitignore: boolean;
	readablePath?: (path: string) => string;
	visible?: (path: string, isFile: boolean) => boolean;
}) {
	const find = createFindToolDefinition(cwd);
	return {
		...find,
		...searchToolText(find),
		execute(...args: Parameters<typeof find.execute>) {
			const signal = args[2];
			const ignored = respectGitignore ? createGitignoreFilter((path) => visible(path, false)) : undefined;
			return createFindToolDefinition(cwd, {
				operations: {
					exists: (path) => existsSync(readablePath(path)),
					async glob(pattern, root, { limit }) {
						if (ignored?.(root, true)) return [];
						const names: string[] = [];
						const matchPath = pattern.includes("/");
						const absolute = isAbsolute(pattern);
						const folded = pattern === pattern.toLowerCase();
						const match = matchPath && !absolute && !pattern.startsWith("**/") ? `**/${pattern}` : pattern;
						const directories = [""];
						for (const dir of directories) {
							signal?.throwIfAborted();
							for (const entry of await readdir(readablePath(join(root, dir)), { withFileTypes: true })) {
								const path = join(dir, entry.name);
								const fullPath = join(root, path);
								if (!visible(fullPath, entry.isFile()) || ignored?.(fullPath, entry.isDirectory())) continue;
								const candidate = absolute ? fullPath : matchPath ? path : basename(path);
								if (matchesGlob(folded ? candidate.toLowerCase() : candidate, match)) {
									names.push(path);
									if (names.length === limit) return names;
								}
								if (entry.isDirectory() && entry.name !== ".git") directories.push(path);
							}
						}
						return names;
					},
				},
			}).execute(...args);
		},
	};
}
