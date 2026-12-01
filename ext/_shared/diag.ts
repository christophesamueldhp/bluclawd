import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const DIAG_ENV = "BLUCLAWD_DIAG";

/** The one BLUCLAWD_ variable a run's host and pi keep, so their phases land in the same log. */
export const keptByRuns = (name: string): boolean => !name.startsWith("BLUCLAWD_") || name === DIAG_ENV;

export const diagLogPath = (agentDir: string): string => join(agentDir, "bluclawd", "diag.jsonl");

/** Logs a phase of a run's start to the agent dir, when BLUCLAWD_DIAG=1. */
export function diag(agentDir: string, phase: string, data: Record<string, unknown> = {}): void {
	if (process.env[DIAG_ENV] !== "1") return;
	try {
		mkdirSync(join(agentDir, "bluclawd"), { recursive: true });
		appendFileSync(diagLogPath(agentDir), `${JSON.stringify({ t: Date.now(), pid: process.pid, phase, ...data })}\n`);
	} catch {}
}
