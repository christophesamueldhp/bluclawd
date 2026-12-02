import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readinessMs } from "../../helpers/heartbeats.ts";

export default function lingerer(pi: ExtensionAPI): void {
	const pidFile = join(process.cwd(), "lingerer.pid");
	const child = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);", pidFile],
		{ stdio: "ignore" },
	);
	child.unref();
	writeFileSync(pidFile, String(child.pid));
	pi.on("session_shutdown", async () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		if (!agentDir) return;
		const gate = join(agentDir, `finish-shutdown-${pi.getSessionName()}`);
		if (!existsSync(`${gate}.hold`)) return;
		const deadline = Date.now() + 2 * readinessMs;
		while (!existsSync(gate) && Date.now() < deadline) await delay(50);
	});
}
