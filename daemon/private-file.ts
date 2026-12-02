import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

let atomicWriteSeq = 1;

function restrictAccess(path: string, mode: number): void {
	if (process.platform === "win32") return;
	try {
		chmodSync(path, mode);
	} catch {}
}

export function ensurePrivateDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	restrictAccess(path, 0o700);
}

export function writeAtomicPrivateFile(filePath: string, content: string): void {
	ensurePrivateDir(dirname(filePath));
	const tmpPath = `${filePath}.tmp.${process.pid}.${atomicWriteSeq++}`;
	try {
		writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
		restrictAccess(tmpPath, 0o600);
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			rmSync(tmpPath, { force: true });
		} catch {}
		throw error;
	}
}
