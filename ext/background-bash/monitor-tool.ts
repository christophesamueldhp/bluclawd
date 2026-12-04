import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withCommandPrefix } from "../_shared/command-prefix.ts";
import { monitorSource } from "../_shared/monitor-source.ts";
import {
	type BackgroundExec,
	type BackgroundJobInfo,
	type BackgroundJobRegistry,
	backgroundBashJobs,
	guardSink,
} from "./background-bash.ts";
import {
	type Batch,
	EVENT_DELIVERY,
	EventBatcher,
	type EventDelivery,
	exitDelivery,
	formatDuration,
	monitorEndMessage,
	monitorEventMessage,
	type OutgoingMessage,
	TokenBucket,
	taskExitMessage,
} from "./monitor-events.ts";

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 3_600_000;
const CAP_TIMEOUT_MS = 1_800_000;
const BATCH_WINDOW_MS = 200;
const WS_NORMAL_CLOSURE = 1000;
const DEFAULT_RATE_LIMIT = { capacity: 10, refillMs: 2000, maxSuppressMs: 30_000 };

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

const MONITOR_DESCRIPTION = `Watch in the background and keep working. Events arrive in chat as notifications. They are not replies from the user, even while you await one.

- For one notice use **bash with \`run_in_background\`**. Exit when the condition holds, e.g. \`until grep -q "Ready in" dev.log; do sleep 0.5; done\`. Unbounded commands stay armed until timeout. Even \`tail -f log | grep -m 1 ...\` hangs when the log goes quiet.
- For each occurrence use monitor with a filtered stream (\`tail -f app.log | grep --line-buffered "ERROR"\`) or a poll loop that emits each new result and exits at a known end, e.g. one line per finished CI check, then \`break\` once none is pending.
- Every pipe stage must flush per line. Use \`grep --line-buffered\` and \`awk\` with \`fflush()\`. Avoid \`| head -N\`, which waits for N lines.
- Each stdout line is an event. Read stderr in the output file with read. For a command you run directly, merge it with \`2>&1\` so failures reach the filter.
- Poll loops handle transient errors (\`curl ... || true\`) and sleep at least 30s for remote APIs or 0.5 to 1s locally.
- **Silence is not success.** The filter must match every terminal state. Match success and \`Traceback|Error|FAILED|Killed|OOM\`, or emit on \`succeeded|failed|cancelled|timeout\` when polling. Before arming, check whether a crash would emit. Widen the filter if unsure.
- Each event adds a message. Never pipe raw logs. Excess events stop the watch. Re-arm with a tighter filter.

Commands use bash's environment. Exit ends the watch and reports the code. Every monitor expires after \`timeout_ms\` (default ${minutes(DEFAULT_TIMEOUT_MS)}, at most ${minutes(CAP_TIMEOUT_MS)}), killing it and sending one notice with the event count. Re-arm when needed. For a long watch, use the maximum and re-arm on expiry. Widen the filter after an unexpected silent expiry. Use task_stop to cancel early.`;

const monitorSchema = Type.Object({
	command: Type.Optional(Type.String({ description: "Shell command or script." })),
	ws: Type.Optional(
		Type.Object(
			{
				url: Type.String(),
				protocols: Type.Optional(Type.Array(Type.String({ pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$" }))),
			},
			{
				description:
					"WebSocket instead of command. One event per text frame, including multiline frames. Binary frames show `[binary frame, N bytes]`. Close ends the watch with its code. Use a filtered feed if available. Prefer it over `websocat` unless frames need shell tools first.",
			},
		),
	),
	description: Type.String({
		description: 'Use a specific label such as "errors in deploy.log". It appears in every notification.',
	}),
	// Optional, not required-with-a-default, because pi validates arguments but never applies
	// schema defaults, so a required field would make omitting it an error rather than
	// the default this documents.
	timeout_ms: Type.Optional(
		Type.Number({
			minimum: 1000,
			maximum: MAX_TIMEOUT_MS,
			default: DEFAULT_TIMEOUT_MS,
			description: `Milliseconds, capped at ${CAP_TIMEOUT_MS}.`,
		}),
	),
});

type MonitorParams = {
	command?: string;
	ws?: { url: string; protocols?: string[] };
	description: string;
	timeout_ms?: number;
};

export function websocketExec(url: string, protocols?: string[]): BackgroundExec {
	return (_command, _cwd, { onData, signal, timeout }) =>
		new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let socket: WebSocket;
			const settle = (fn: () => void) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				fn();
			};
			const onAbort = () => {
				socket.close();
				settle(() => reject(new Error("aborted")));
			};
			try {
				socket = new WebSocket(url, protocols);
			} catch (err) {
				reject(err instanceof Error ? err : new Error(String(err)));
				return;
			}
			socket.binaryType = "arraybuffer";
			if (signal?.aborted) return onAbort();
			signal?.addEventListener("abort", onAbort, { once: true });
			if (timeout !== undefined) {
				timer = setTimeout(() => {
					socket.close();
					settle(() => reject(new Error(`timeout:${timeout}`)));
				}, timeout * 1000);
			}
			socket.addEventListener("message", (event) => {
				const text =
					typeof event.data === "string"
						? event.data
						: `[binary frame, ${(event.data as ArrayBuffer).byteLength} bytes]`;
				onData(Buffer.from(text.endsWith("\n") ? text : `${text}\n`));
			});
			socket.addEventListener("error", (event) => {
				const message = (event as ErrorEvent).message || "connection failed";
				onData(Buffer.from(`[WebSocket error: ${message}]\n`));
			});
			socket.addEventListener("close", (event) => {
				const reason = event.reason ? ` ${event.reason}` : "";
				onData(Buffer.from(`[WebSocket closed: ${event.code}${reason}]\n`));
				settle(() => resolve({ exitCode: event.code === WS_NORMAL_CLOSURE ? 0 : event.code }));
			});
		});
}

export interface MonitorToolDeps {
	sendMessage: (message: OutgoingMessage<unknown>, options: EventDelivery) => void;
	cwd: string;
	exec: BackgroundExec;
	commandPrefix?: () => string | undefined;
	registry?: BackgroundJobRegistry;
	rateLimit?: { capacity: number; refillMs: number; maxSuppressMs: number };
}

export function createMonitorTool(deps: MonitorToolDeps): ToolDefinition<typeof monitorSchema, undefined> {
	const registry = deps.registry ?? backgroundBashJobs;
	const rateLimit = deps.rateLimit ?? DEFAULT_RATE_LIMIT;

	return {
		name: "monitor",
		label: "monitor",
		defaultActive: false,
		description: MONITOR_DESCRIPTION,
		promptSnippet: "Watch a command or WebSocket for events",
		parameters: monitorSchema,
		async execute(toolCallId, params: MonitorParams, _signal, _onUpdate, ctx) {
			const source = monitorSource(params);
			if (source.kind === "invalid") {
				return { content: [{ type: "text", text: source.reason }], isError: true, details: undefined };
			}
			const command = source.kind === "command" ? source.command : undefined;
			const timeout = Math.min(params.timeout_ms ?? DEFAULT_TIMEOUT_MS, CAP_TIMEOUT_MS) / 1000;

			const bucket = new TokenBucket(rateLimit);
			let suppressed = 0;
			let suppressedSince: number | undefined;
			let lastSuppressedAt: number | undefined;
			let overloadSuppressed = 0;
			const batcher = new EventBatcher({
				delayMs: BATCH_WINDOW_MS,
				maxLines: Number.POSITIVE_INFINITY,
				maxBytes: Number.POSITIVE_INFINITY,
				onFlush: guardSink((batch: Batch) => deliver(batch.lines)),
			});
			let current: BackgroundJobInfo | undefined;

			const deliver = (lines: string[]) => {
				if (!current) return;
				const job = registry.get(current.id) ?? current;
				if (job.exit || job.killed) return;
				const now = Date.now();
				if (lastSuppressedAt !== undefined && now - lastSuppressedAt >= rateLimit.refillMs) {
					suppressedSince = undefined;
					lastSuppressedAt = undefined;
					overloadSuppressed = 0;
				}
				if (!bucket.take(now)) {
					suppressed++;
					overloadSuppressed++;
					suppressedSince ??= now;
					lastSuppressedAt = now;
					if (now - suppressedSince > rateLimit.maxSuppressMs) {
						registry.kill(job.id, {
							reason: `[Monitor stopped — too much output (${overloadSuppressed} events suppressed over ${Math.round((now - suppressedSince) / 1000)}s). Restart with a more selective source.]`,
						});
					}
					return;
				}
				const notice =
					suppressed > 0
						? [
								`[${suppressed} events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]`,
							]
						: [];
				suppressed = 0;
				registry.recordEvent(job.id);
				deps.sendMessage(monitorEventMessage(job, [...notice, ...lines]), EVENT_DELIVERY);
			};

			current = registry.start({
				command: source.kind === "ws" ? source.url : source.command,
				cwd: deps.cwd,
				exec:
					source.kind === "ws"
						? websocketExec(source.url, source.protocols)
						: (command, cwd, options) =>
								deps.exec(withCommandPrefix(deps.commandPrefix?.(), command), cwd, options),
				owner: ctx?.sessionManager?.getSessionId(),
				idPrefix: command === undefined ? "s" : "b",
				description: params.description,
				timeout,
				kind: "monitor",
				onLines: (lines) => batcher.push(lines),
				onExit: (job) => {
					const { lines } = batcher.take();
					if (lines.length > 0) registry.recordEvent(job.id);
					if (job.killed && !job.stopReason && !job.stoppedByUser) return;
					if (job.stoppedByUser) {
						deps.sendMessage(taskExitMessage(job, toolCallId), exitDelivery(job));
						return;
					}
					if (job.exit?.error?.startsWith("timeout:")) {
						const events = registry.get(job.id)?.events ?? job.events;
						const expired =
							events === 0
								? `[Monitor expired after ${formatDuration(timeout * 1000)} with no events delivered. Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]`
								: `[Monitor expired after ${formatDuration(timeout * 1000)} with ${events} ${events === 1 ? "event" : "events"} delivered. Re-arm it if you still need the watch.]`;
						deps.sendMessage(monitorEventMessage(job, [...lines, expired]), EVENT_DELIVERY);
						return;
					}
					deps.sendMessage(monitorEndMessage(job, lines), EVENT_DELIVERY);
				},
			});

			const lifetime = `expires in ${formatDuration(timeout * 1000)} unless the source ends first; you get one notice at expiry — re-arm if you still need the watch`;
			return {
				content: [
					{
						type: "text",
						text: `Monitor started (task ${current.id}, ${lifetime}). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`,
					},
				],
				details: undefined,
			};
		},
	};
}
