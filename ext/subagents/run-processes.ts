import { processAlive, processGroupAlive } from "../../daemon/processes.ts";
import { endRunProcesses, type RunContainment } from "../sandbox/run-containment.ts";

export const STOP_GRACE_MS = 10_000;
const HOST_CHECK_MS = 100;
const KILL_WAIT_MS = 5000;

export function stopRpcHost(hostPid: number): void {
	try {
		process.kill(hostPid, "SIGTERM");
	} catch {}
}

export function until(done: () => boolean, signal: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		const check = () => {
			if (done()) return finish(true);
			if (signal.aborted) return finish(false);
		};
		const finish = (result: boolean) => {
			clearInterval(timer);
			signal.removeEventListener("abort", check);
			resolve(result);
		};
		const timer = setInterval(check, HOST_CHECK_MS);
		signal.addEventListener("abort", check);
		check();
	});
}

export async function endHostGroup(
	hostPid: number,
	contained: RunContainment | undefined,
	cleanupAlreadyUncertain?: () => boolean,
): Promise<boolean> {
	const gone = () => !processGroupAlive(hostPid);
	const finished = () => gone() || (cleanupAlreadyUncertain?.() === true && !processAlive(hostPid));
	if (!(await until(finished, AbortSignal.timeout(STOP_GRACE_MS))) && processGroupAlive(hostPid, { fresh: true })) {
		try {
			process.kill(-hostPid, "SIGKILL");
		} catch {}
		if (!(await until(finished, AbortSignal.timeout(KILL_WAIT_MS)))) return false;
	}
	if (cleanupAlreadyUncertain?.() && processGroupAlive(hostPid, { fresh: true })) return false;
	return contained ? endRunProcesses(contained) : true;
}
