import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { OrchestratorClient } from "../daemon/orchestrator-client.ts";

vi.mock("node:child_process", { spy: true });
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

function daemonWithPreload(source: string): OrchestratorClient {
	const dir = mkdtempSync(join(tmpdir(), "bc-daemon-start-"));
	vi.stubEnv("PI_SERVER_DIR", dir);
	const preload = `data:text/javascript,${encodeURIComponent(source)}`;
	onTestFinished(() => {
		vi.mocked(spawn).mockReset();
		rmSync(dir, { recursive: true, force: true });
	});
	vi.mocked(spawn).mockImplementationOnce((command, args, options) => {
		const daemon = realSpawn(command, ["--import", preload, ...args], options);
		const closed = new Promise<void>((resolve) => daemon.once("close", () => resolve()));
		onTestFinished(async () => {
			daemon.kill();
			await closed;
		});
		return daemon;
	});
	return new OrchestratorClient();
}

describe("daemon startup", () => {
	it("waits for a daemon that starts listening after more than three seconds", async () => {
		const client = daemonWithPreload(`import { setTimeout } from "node:timers/promises"; await setTimeout(4_000);`);
		expect(await client.ensureDaemon()).toBe(true);
	});

	it("reports a daemon that exits at once without waiting out the startup budget", async () => {
		const client = daemonWithPreload("process.exit(1);");
		const started = performance.now();
		expect(await client.ensureDaemon()).toBe(false);
		expect(performance.now() - started).toBeLessThan(10_000);
	});
});
