import { spawn } from "node:child_process";
import { onTestFinished } from "vitest";
import { sigkillIfAlive } from "./test-processes.ts";

export { sigkillIfAlive };
export async function leaderlessGroup(): Promise<number> {
	const leader = spawn("/bin/sh", ["-c", "sleep 60 & exit 0"], { detached: true, stdio: "ignore" });
	const pid = leader.pid;
	if (pid === undefined) throw new Error("the host did not start");
	onTestFinished(() => {
		sigkillIfAlive(-pid);
	});
	await new Promise((resolve) => leader.once("exit", resolve));
	return pid;
}
