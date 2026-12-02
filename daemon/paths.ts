import { chmodSync, type Dirent, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function defaultServerDir(): string {
	return join(homedir(), ".pi", "server");
}

export function getServerDir(): string {
	const envDir = process.env.PI_SERVER_DIR;
	if (envDir) {
		return envDir;
	}

	const configDir = process.env.PI_CONFIG_DIR;
	return configDir ? join(configDir, "server") : defaultServerDir();
}

export function ensureOwnerOnlyServerDir(dir: string = getServerDir()): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

export function getSocketPath(): string {
	return join(getServerDir(), "server.sock");
}

export function newestMtimeMs(dir: string): number {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	let newest = 0;
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			newest = Math.max(newest, newestMtimeMs(full));
		} else if (entry.isFile()) {
			newest = Math.max(newest, mtimeMsOrZeroIfGone(full));
		}
	}
	return newest;
}

function mtimeMsOrZeroIfGone(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

export function daemonAgentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return join(homedir(), ".pi", "agent");
	if (dir === "~") return homedir();
	return dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
}
