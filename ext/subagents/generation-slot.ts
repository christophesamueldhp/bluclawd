import { OrchestratorClient } from "../../daemon/orchestrator-client.ts";
import { sharedRef } from "../_shared/global-state.ts";
import { RUN_SLOT_ENV } from "./nested-runtime.ts";

const currentSlot = sharedRef<ReturnType<typeof createSlot> | undefined>("generationSlot", undefined);
const QUEUE_TRIES = 3;

export function generationSlot() {
	const run = process.env[RUN_SLOT_ENV];
	if (!run) return undefined;
	let slot = currentSlot.get();
	if (!slot) {
		slot = createSlot(run);
		currentSlot.set(slot);
	}
	return slot;
}

function createSlot(run: string) {
	let held = true;
	let operation = Promise.resolve();
	const inOrder = <T>(action: () => Promise<T>): Promise<T> => {
		const next = operation.then(action);
		operation = next.then(
			() => {},
			() => {},
		);
		return next;
	};

	const ask = async (request: (queue: OrchestratorClient) => Promise<boolean>, signal?: AbortSignal) => {
		const queue = new OrchestratorClient();
		let failures = 0;
		while (!signal?.aborted) {
			try {
				if (await request(queue)) return;
				failures = 0;
			} catch (error) {
				signal?.throwIfAborted();
				if (++failures >= QUEUE_TRIES) throw error;
				await queue.ensureDaemon();
			}
		}
		signal?.throwIfAborted();
	};

	const giveUpSlot = () =>
		ask(async (queue) => {
			await queue.suspendRun(run);
			held = false;
			return true;
		});

	const suspend = () =>
		inOrder(async () => {
			if (held) await giveUpSlot();
		});

	const withSlot = <T>(use: () => T, signal?: AbortSignal): Promise<T> =>
		inOrder(async () => {
			signal?.throwIfAborted();
			if (!held) {
				try {
					await ask((queue) => queue.wakeRun(run, signal), signal);
				} catch (error) {
					if (signal?.aborted) await giveUpSlot();
					throw error;
				}
				held = true;
			}
			return use();
		});

	return { suspend, withSlot };
}
