import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OrchestratorClient } from "../daemon/orchestrator-client.ts";
import { processAlive } from "../daemon/processes.ts";
import { EXTERNAL_TTL_MS } from "../daemon/supervisor.ts";
import { fixturePiCli, hasTmux, PI_CLI, type RealPi, startRealPi } from "./helpers/real-pi.ts";
import { runNamed, storedHost } from "./helpers/run-files.ts";
import { waitFor } from "./helpers/wait-for.ts";

const HANGUP_UNHEARD = fileURLToPath(new URL("./fixtures/real-pi/hangup-unheard.ts", import.meta.url));
const PI_VERSION = (
	JSON.parse(readFileSync(join(dirname(PI_CLI), "../../package.json"), "utf8")) as { version: string }
).version;

/** A recorded pi install that never hears a SIGHUP, so the daemon launches its runs (#69, #70). */
function hangupUnheardPi(dir: string): string {
	const cli = fixturePiCli(dir, PI_VERSION);
	writeFileSync(cli, `import ${JSON.stringify(pathToFileURL(HANGUP_UNHEARD).href)};`);
	return cli;
}

const panePid = (real: RealPi, pane: string) =>
	Number(
		spawnSync("tmux", ["-S", real.tmux.socket, "display-message", "-p", "-t", `=${pane}:`, "#{pane_pid}"], {
			encoding: "utf8",
		}).stdout.trim(),
	);

async function quit(real: RealPi, pane: string): Promise<void> {
	const pid = panePid(real, pane);
	real.tmux.hangUpAsQuit(pane);
	await waitFor(() => expect(processAlive(pid)).toBe(false));
}

const unheard = (real: RealPi) => hangupUnheardPi(join(real.agentDir, "..", "unheard-pi"));

describe.skipIf(!hasTmux)("a quit of the user's session", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	async function quitWithARunWorking(cli?: (real: RealPi) => string) {
		const real = await startRealPi();
		pi = real;
		real.script("main", [
			{ tool: "subagent", args: { agent: "explorer", name: "look", task: "Look around.", background: true } },
			{ text: "Launched." },
		]);
		real.script("look", [{ text: "Never reached.", until: join(real.agentDir, "never") }]);
		const pane = real.start(["--", "delegate"], cli?.(real));
		await real.waitForRequests("look", 1);
		const { hostPid } = storedHost(runNamed(real.agentDir, "look").runDir);
		await quit(real, pane);
		return { real, hostPid };
	}

	const closed = async ({ real, hostPid }: Awaited<ReturnType<typeof quitWithARunWorking>>) => {
		await waitFor(() => expect(processAlive(hostPid)).toBe(false));
		expect(runNamed(real.agentDir, "look").record).toMatchObject({
			stopSource: "session_invalidated",
			stopReason: "Parent session shutting down",
		});
	};

	it("closes its runs", async () => {
		await closed(await quitWithARunWorking());
	});

	it("closes its runs, though its pi ends on its closed terminal before it takes the hang-up", async () => {
		await closed(await quitWithARunWorking(unheard));
	});
});

describe.skipIf(!hasTmux)("a quit whose pi ends on its closed terminal before it takes the hang-up", () => {
	let pi: RealPi | undefined;
	afterEach(async () => {
		await pi?.stop();
		pi = undefined;
	});

	async function started(...names: string[]) {
		const real = await startRealPi();
		pi = real;
		const pane: Record<string, string> = {};
		for (const [index, name] of names.entries()) {
			real.script(name, [{ text: "ready" }]);
			pane[name] = real.start(["--name", name, "--", "hello"], index === 0 ? unheard(real) : undefined);
			await real.waitForRequests(name, 1);
		}
		const session = (name: string) =>
			waitFor(async () => {
				const id = (await real.rows()).find((row) => row.label === name && row.status === "online")?.sessionId;
				if (!id) throw new Error(`${name} is not listed live yet`);
				return id;
			});
		return { real, pane, session };
	}

	it("stops its row at once, as its unregister does, not once its heartbeat lapses", async () => {
		const { real, pane, session } = await started("alpha");
		const alpha = await session("alpha");
		await quit(real, pane.alpha);
		await waitFor(
			async () => expect((await real.rows()).find((row) => row.sessionId === alpha)?.status).toBe("stopped"),
			{ timeout: EXTERNAL_TTL_MS / 2 },
		);
	});

	it("leaves its collaboration, which ends with the last but one", async () => {
		const { real, pane, session } = await started("alpha", "beta");
		const beta = await session("beta");
		real.tmux.sendKeys(pane.alpha, ["/collaborate beta: Fix the HERON parser", "Enter"]);
		await waitFor(() =>
			expect(real.tmux.capture(pane.alpha, 60).join("\n")).toContain("Collaboration opened with beta"),
		);
		await quit(real, pane.alpha);
		await waitFor(async () =>
			expect(
				(await new OrchestratorClient().collaboration({ sessionId: beta, action: "get" })).collaboration,
			).toBeUndefined(),
		);
	});
});
