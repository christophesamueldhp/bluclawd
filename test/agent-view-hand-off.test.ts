import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { currentDaemonBuildId } from "../daemon/orchestrator-client.ts";

const HELPER = join(import.meta.dirname, "..", "ext", "_shared", "after-exit.ts");

async function fakeDaemon(
	dir: string,
	buildId: string,
): Promise<{ server: Server; requests: Array<Record<string, unknown>> }> {
	const requests: Array<Record<string, unknown>> = [];
	const server = createServer((socket) => {
		socket.on("data", (chunk) => {
			const request = JSON.parse(chunk.toString().trim()) as Record<string, unknown>;
			requests.push(request);
			const reply = { type: request.type === "save" ? "ack" : `${request.type}_result`, ok: true, instances: [] };
			socket.end(`${JSON.stringify({ ...reply, buildId })}\n`);
		});
	});
	await new Promise<void>((resolve) => server.listen(join(dir, "server.sock"), resolve));
	return { server, requests };
}

describe("after-exit.ts run as the exit helper", () => {
	let dir: string | undefined;
	let server: Server | undefined;

	afterEach(async () => {
		server?.close();
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	async function runHelper(
		steps: unknown[],
		buildId = currentDaemonBuildId(),
	): Promise<Array<Record<string, unknown>>> {
		dir = await mkdtemp(join(tmpdir(), "handoff-"));
		const daemon = await fakeDaemon(dir, buildId);
		server = daemon.server;
		const gone = spawn(process.execPath, ["-e", ""]);
		await new Promise((resolve) => gone.once("exit", resolve));
		const helper = spawn(process.execPath, [HELPER, String(gone.pid), JSON.stringify(steps)], {
			env: { ...process.env, PI_SERVER_DIR: dir },
			stdio: "ignore",
		});
		expect(await new Promise((resolve) => helper.once("exit", resolve))).toBe(0);
		return daemon.requests;
	}

	it("saves the session as a row without starting it, whether or not a turn was running", async () => {
		for (const working of [false, true]) {
			const requests = await runHelper([{ save: { cwd: "/p", sessionFile: "/p/s.jsonl", working } }]);
			expect(requests).toContainEqual({ type: "save", cwd: "/p", sessionFile: "/p/s.jsonl" });
			server?.close();
		}
	});

	it("tells a quit's unregister, save and collaboration leave in order", async () => {
		const requests = await runHelper([
			{ unregister: "i1", reason: "quit" },
			{ save: { cwd: "/p", sessionFile: "/p/s.jsonl" } },
			{ leaveCollaboration: "s1" },
		]);
		expect(requests.filter(({ type }) => ["unregister", "save", "collaboration"].includes(String(type)))).toEqual([
			expect.objectContaining({ type: "unregister", instanceId: "i1", reason: "quit" }),
			expect.objectContaining({ type: "save", cwd: "/p", sessionFile: "/p/s.jsonl" }),
			expect.objectContaining({ type: "collaboration", sessionId: "s1", action: "leave" }),
		]);
	});

	it("saves the row to a newer daemon without asking it to shut down", async () => {
		const requests = await runHelper(
			[{ save: { cwd: "/p", sessionFile: "/p/s.jsonl" } }],
			`${Date.UTC(2099, 0, 1)}|1.5.2`,
		);
		expect(requests).toContainEqual({ type: "save", cwd: "/p", sessionFile: "/p/s.jsonl" });
		expect(requests).not.toContainEqual(expect.objectContaining({ type: "shutdown" }));
	});
});
