import { tellDaemonAfterExit } from "../_shared/after-exit.ts";

export interface BackgroundableSession {
	cwd: string;
	label?: string;
	sessionFile: string;
	sessionId?: string;
	parent?: string;
}

export function spawnDetachedRowSaver(outgoing: BackgroundableSession, pid: number = process.pid): void {
	tellDaemonAfterExit([{ save: outgoing }], pid);
}
