import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { SaveRequest } from "../../daemon/ipc/protocol.ts";
import { type EndReason, OrchestratorClient, piPackageRoot } from "../../daemon/orchestrator-client.ts";

const EXIT_WAIT_MS = 60_000;

/** What a pi tells the daemon as it ends, in order. `save` starts the daemon if it is down; the others do not. */
export type AfterExit =
	| { unregister: string; reason: EndReason }
	| { leaveCollaboration: string }
	| { save: Omit<SaveRequest, "type"> };

/** Has a detached process tell the daemon `steps` once the pi with `pid` has exited. */
export function tellDaemonAfterExit(steps: AfterExit[], pid: number = process.pid): void {
	const root = piPackageRoot();
	spawn(process.execPath, [fileURLToPath(import.meta.url), String(pid), JSON.stringify(steps)], {
		detached: true,
		stdio: "ignore",
		env: root ? { ...process.env, PI_PACKAGE_ROOT: root } : process.env,
	}).unref();
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function main(pid: number, steps: AfterExit[]): Promise<void> {
	const deadline = Date.now() + EXIT_WAIT_MS;
	while (isAlive(pid)) {
		if (Date.now() > deadline) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const client = new OrchestratorClient();
	for (const step of steps) {
		if ("save" in step) {
			if (!(await client.ensureDaemon())) return;
			await OrchestratorClient.restartIfOlder(client);
			await client.save(step.save).catch(() => undefined);
		} else if ("unregister" in step) {
			await client.unregister(step.unregister, step.reason).catch(() => undefined);
		} else {
			await client.collaboration({ sessionId: step.leaveCollaboration, action: "leave" }).catch(() => undefined);
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	void main(Number(process.argv[2]), JSON.parse(process.argv[3] ?? "[]") as AfterExit[]);
}
