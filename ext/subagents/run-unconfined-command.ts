import { type StdioOptions, spawn } from "node:child_process";
import { constants } from "node:os";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { watchRunProcesses } from "./run-process-reaper.ts";

type CommandOptions = Parameters<BashOperations["exec"]>[2];
const EXIT_PIPE = 19;
// A job in a separate process group can be reparented as soon as Bash exits.
const HOLD_BASH_ON_EXIT = `trap '{ printf "\\n" >&${EXIT_PIPE} && read -r -n 1 -t 5 <&${EXIT_PIPE}; } 2>/dev/null' EXIT`;
type CommandEnd =
	| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
	| { kind: "error"; error: Error }
	| { kind: "abort" }
	| { kind: "timeout" };

export async function runUnconfinedCommand(
	command: string,
	cwd: string,
	{ env, onData, signal, timeout }: CommandOptions,
	uncertain: () => void,
): ReturnType<BashOperations["exec"]> {
	if (signal?.aborted) throw new Error("aborted");
	if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647)) {
		throw new Error("Invalid timeout: must be a positive finite number of seconds within the timer limit");
	}
	const stdio: StdioOptions = ["ignore", "pipe", "pipe", ...Array<"ignore">(EXIT_PIPE - 3).fill("ignore"), "pipe"];
	const child = spawn("/bin/bash", ["-c", `${HOLD_BASH_ON_EXIT}\n${command}`], { cwd, env, detached: true, stdio });
	child.stdout?.on("data", onData);
	child.stderr?.on("data", onData);
	const closed = new Promise<void>((resolve) => child.once("close", resolve));
	let finish: (end: CommandEnd) => void = () => {};
	const finished = new Promise<CommandEnd>((resolve) => {
		finish = resolve;
		child.once("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
		child.once("error", (error) => resolve({ kind: "error", error }));
	});
	const reaper = watchRunProcesses(child, true);
	const exitPipe = child.stdio.at(EXIT_PIPE);
	if (exitPipe instanceof Duplex) {
		exitPipe.on("error", () => {});
		exitPipe.once("data", () => {
			void reaper?.capture().then(() => exitPipe.end("\n"));
		});
	}
	const abort = () => finish({ kind: "abort" });
	signal?.addEventListener("abort", abort, { once: true });
	const timer = timeout === undefined ? undefined : setTimeout(() => finish({ kind: "timeout" }), timeout * 1000);
	try {
		const end = await finished;
		clearTimeout(timer);
		if (reaper && !(await reaper.reap(end.kind === "abort" || end.kind === "timeout"))) uncertain();
		await Promise.race([closed, delay(100)]);
		if (signal?.aborted) throw new Error("aborted");
		switch (end.kind) {
			case "exit":
				return { exitCode: end.code ?? (end.signal ? 128 + constants.signals[end.signal] : 1) };
			case "error":
				throw end.error;
			case "abort":
				throw new Error("aborted");
			case "timeout":
				throw new Error(`timeout:${timeout}`);
		}
	} finally {
		signal?.removeEventListener("abort", abort);
		exitPipe?.destroy();
		child.stdout?.destroy();
		child.stderr?.destroy();
	}
}
