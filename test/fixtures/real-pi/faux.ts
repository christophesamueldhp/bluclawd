import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type JsonObject,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";

export type FauxStep = (
	| { text: string; stallMs?: number; error?: string }
	| { tool: string; args: JsonObject }
	| { calls: { tool: string; args: JsonObject }[] }
) & {
	until?: string;
	/** The calls of this step may fail. A failure no step expects fails the test. */
	expectError?: true;
};

export interface UnexpectedToolError {
	session: string;
	step: number;
	tool: string;
	text: string;
}

export const FAUX_MODELS = [
	{ id: "faux-1", reasoning: false },
	{ id: "faux-2", reasoning: true },
	{ id: "faux-3", reasoning: true },
];

export function fauxDir(agentDir: string): string {
	return join(agentDir, "faux");
}

export const unexpectedToolErrorsPath = (agentDir: string): string =>
	join(fauxDir(agentDir), "unexpected-tool-errors.jsonl");

export default fauxModels(FAUX_MODELS);

export function fauxModels(models: typeof FAUX_MODELS, provider = "faux") {
	return (pi: ExtensionAPI) => fauxPi(pi, models, provider);
}

function fauxPi(pi: ExtensionAPI, models: typeof FAUX_MODELS, provider: string): void {
	const faux = fauxProvider({ provider, models });
	const fauxFiles = () => {
		const dir = fauxDir(getAgentDir());
		const key = pi.getSessionName() ?? "main";
		const log = join(dir, `${key}.requests.jsonl`);
		const script = join(dir, `${key}.json`);
		return {
			dir,
			key,
			log,
			asked: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0),
			steps: () => (existsSync(script) ? (JSON.parse(readFileSync(script, "utf8")) as FauxStep[]) : []),
		};
	};
	const respond: FauxResponseFactory = async (context, options, _state, model) => {
		faux.appendResponses([respond]);
		const { dir, key, log, asked, steps } = fauxFiles();
		mkdirSync(dir, { recursive: true });
		const before = asked();
		appendFileSync(
			log,
			`${JSON.stringify({ piVersion: VERSION, provider: model.provider, model: model.id, reasoning: options?.reasoning, messages: context.messages })}\n`,
		);
		const step = steps()[before];
		if (!step) return fauxAssistantMessage(`faux script for ${key} ran dry`);
		if ("stallMs" in step && step.stallMs) {
			const { signal } = options ?? {};
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, step.stallMs);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
		if (step.until) {
			const { signal } = options ?? {};
			while (!existsSync(step.until) && !signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 25));
		}
		if ("text" in step) {
			const failed = step.error === undefined ? {} : { stopReason: "error" as const, errorMessage: step.error };
			return fauxAssistantMessage(fauxText(step.text), failed);
		}
		const calls = "calls" in step ? step.calls : [step];
		return fauxAssistantMessage(
			calls.map(({ tool, args }) => fauxToolCall(tool, args)),
			{ stopReason: "toolUse" },
		);
	};
	faux.setResponses([respond]);
	pi.registerProvider(faux.provider);
	// The script goes on to its next step after a failed call, so a test learns of the failure here or not at all.
	// tool_execution_end, unlike tool_result, also comes for a call that never ran: unknown, invalid or blocked.
	pi.on("tool_execution_end", (event) => {
		if (!event.isError || event.parentToolCallId) return;
		const { key, asked, steps } = fauxFiles();
		const step = asked();
		if (steps()[step - 1]?.expectError) return;
		const content: unknown[] = Array.isArray(event.result?.content) ? event.result.content : [];
		const text = content.map((block) => (block as { text?: string }).text ?? "").join("");
		const failure: UnexpectedToolError = { session: key, step, tool: event.toolName, text };
		appendFileSync(unexpectedToolErrorsPath(getAgentDir()), `${JSON.stringify(failure)}\n`);
	});
}
