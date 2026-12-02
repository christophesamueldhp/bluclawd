import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionUIContext, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { RUN_PANE_ENV } from "../../daemon/tmux.ts";
import { sharedRef } from "../_shared/global-state.ts";
import { writeAtomicPrivateFile } from "./storage.ts";

export const paneApprovalsUnanswerable = sharedRef<AbortSignal | undefined>("run-pane-unanswerable", undefined);
export const paneApprovalCache = sharedRef<RelayRunQuestion | undefined>("run-pane-approval-cache", undefined);

const approval = Type.Object({
	kind: Type.Optional(Type.Literal("approval")),
	action: Type.String(),
	target: Type.String(),
	cache: Type.Optional(Type.Union([Type.Literal("lookup"), Type.Literal("remember")])),
});
const selection = Type.Object({
	kind: Type.Literal("selection"),
	title: Type.String(),
	options: Type.Array(Type.String(), { minItems: 1 }),
});
const confirmation = Type.Object({ kind: Type.Literal("confirmation"), title: Type.String(), message: Type.String() });
const input = Type.Object({
	kind: Type.Literal("input"),
	title: Type.String(),
	placeholder: Type.Optional(Type.String()),
	timeout: Type.Optional(Type.Number()),
});
const editor = Type.Object({
	kind: Type.Literal("editor"),
	title: Type.String(),
	prefill: Type.Optional(Type.String()),
});
const question = Type.Union([approval, selection, confirmation, input, editor]);
const storedRequest = Type.Intersect([
	question,
	Type.Object({ id: Type.String(), path: Type.Optional(Type.Array(Type.String())) }),
]);

type RunApprovalAsk = Static<typeof approval>;
type RunQuestion = Static<typeof question>;
export type RunApprovalRequest = Static<typeof storedRequest>;
export const isTypedRunQuestion = (question: Pick<RunQuestion, "kind">) =>
	question.kind === "input" || question.kind === "editor";

export const NETWORK_ACCESS = "network access to";
export const APPROVAL_CHECK_MS = 50;
export const ORCHESTRATOR_ABSENT_AFTER_MS = 5000;

type RunApprovalAnswer = "allow" | "deny" | "blocked";
export type RunQuestionAnswer = RunApprovalAnswer | { value: string } | { confirmed: boolean };

/** The title of an approval's dialog in a run's pi is the request itself, which the host reads back. */
const TITLE_PREFIX = "bluclawd-run-approval:";
const ALLOW = "allow";
const DENY = "deny";

function selectInRun(
	ui: Pick<ExtensionUIContext, "select">,
	question: RunApprovalAsk | Static<typeof selection>,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const inPane = Boolean(process.env[RUN_PANE_ENV]);
	const unanswerable = inPane ? paneApprovalsUnanswerable.get() : undefined;
	const ends = [signal, unanswerable].filter((ending): ending is AbortSignal => ending !== undefined);
	const title = inPane
		? question.kind === "selection"
			? question.title
			: `Allow this subagent ${question.action} ${question.target}?`
		: `${TITLE_PREFIX}${JSON.stringify(question)}`;
	const options = question.kind === "selection" ? question.options : [ALLOW, DENY];
	return ui.select(title, options, { signal: ends.length ? AbortSignal.any(ends) : undefined });
}

export async function askRunSelection(
	ui: Pick<ExtensionUIContext, "select">,
	title: string,
	options: readonly string[],
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const choices = [...options];
	const answer = await selectInRun(ui, { kind: "selection", title, options: choices }, signal);
	return answer !== undefined && choices.includes(answer) ? answer : undefined;
}

export async function askRunApproval(
	ui: Pick<ExtensionUIContext, "select">,
	ask: RunApprovalAsk,
	signal: AbortSignal | undefined,
): Promise<ToolCallEventResult | undefined> {
	const { action, target } = ask;
	const cache = process.env[RUN_PANE_ENV] ? paneApprovalCache.get() : undefined;
	const useCache = (mode: "lookup" | "remember") => {
		const timeout = AbortSignal.timeout(ORCHESTRATOR_ABSENT_AFTER_MS);
		return cache?.({ action, target, cache: mode, path: [] }, signal ? AbortSignal.any([signal, timeout]) : timeout);
	};
	if (cache && (await useCache("lookup")) === "allow") return undefined;
	if (signal?.aborted) return { block: true, reason: "The approval request was cancelled." };
	const answer = await selectInRun(ui, { action, target }, signal);
	if (answer === ALLOW) {
		if (cache) await useCache("remember");
		return undefined;
	}
	if (answer === DENY) return { block: true, reason: `Refused: the user did not allow ${ask.action} ${ask.target}.` };
	return {
		block: true,
		reason: `Blocked: ${ask.action} ${ask.target} needs the user's approval, and the user could not be asked. Do not work around it: tell your orchestrator with subagent_message (kind "blocker"), or name it in your report.`,
	};
}

export function runDialogAsked(event: Record<string, unknown>): RunQuestion | undefined {
	const { method, title, options, message } = event;
	if (typeof title !== "string") return undefined;
	if (method === "confirm" && typeof message === "string") return { kind: "confirmation", title, message };
	if (method === "input") {
		const prompt = { kind: "input", title, placeholder: event.placeholder, timeout: event.timeout };
		return Value.Check(input, prompt) ? prompt : undefined;
	}
	if (method === "editor") {
		const prompt = { kind: "editor", title, prefill: event.prefill };
		return Value.Check(editor, prompt) ? prompt : undefined;
	}
	if (method !== "select") return undefined;
	if (!title.startsWith(TITLE_PREFIX)) {
		const prompt = { kind: "selection", title, options };
		return Value.Check(selection, prompt) ? prompt : undefined;
	}
	try {
		const ask: unknown = JSON.parse(title.slice(TITLE_PREFIX.length));
		if (Value.Check(selection, ask)) return ask;
		if (Value.Check(approval, ask)) return { action: ask.action, target: ask.target };
	} catch {
		return undefined;
	}
}

export const dialogAnswer = (answer: RunQuestionAnswer | undefined) => {
	if (typeof answer === "object") return answer;
	return answer === "allow" ? { value: ALLOW } : answer === "deny" ? { value: DENY } : { cancelled: true };
};

const dir = (runDir: string, generation: number) => join(runDir, "approvals", String(generation));
const file = (runDir: string, generation: number, id: string, ending: string) =>
	join(dir(runDir, generation), `${id}.${ending}`);
const isSafeFileName = (id: string) => /^[\w-]+$/.test(id);
const dialogResponse = Type.Union([Type.Object({ value: Type.String() }), Type.Object({ confirmed: Type.Boolean() })]);

export function storeRunApprovalRequest(runDir: string, generation: number, request: RunApprovalRequest): boolean {
	if (!isSafeFileName(request.id)) return false;
	writeAtomicPrivateFile(file(runDir, generation, request.id, "json"), JSON.stringify(request));
	return true;
}

function readRunApprovalRequests(runDir: string, generation: number, openOnly: boolean): RunApprovalRequest[] {
	let files: string[];
	try {
		files = readdirSync(dir(runDir, generation));
	} catch {
		return [];
	}
	return files.flatMap((name) => {
		const id = name.endsWith(".json") ? name.slice(0, -".json".length) : undefined;
		if (!id || !isSafeFileName(id)) return [];
		if (openOnly && (files.includes(`${id}.answer`) || files.includes(`${id}.withdrawn`))) return [];
		try {
			const request: unknown = JSON.parse(readFileSync(join(dir(runDir, generation), name), "utf8"));
			return Value.Check(storedRequest, request) && request.id === id ? [request] : [];
		} catch {
			return [];
		}
	});
}

export const openRunApprovalRequests = (runDir: string, generation: number) =>
	readRunApprovalRequests(runDir, generation, true);

export const markRunApprovalSeen = (runDir: string, generation: number, id: string) =>
	writeAtomicPrivateFile(file(runDir, generation, id, "seen"), "");

export function runApprovalSeenAt(runDir: string, generation: number, id: string): number {
	try {
		return statSync(file(runDir, generation, id, "seen")).mtimeMs;
	} catch {
		return 0;
	}
}

export function answerRunApproval(
	runDir: string,
	generation: number,
	request: RunApprovalRequest,
	answer: RunQuestionAnswer,
): void {
	const { id } = request;
	if (runApprovalWithdrawn(runDir, generation, id)) return;
	const reply = file(runDir, generation, id, "answer");
	writeAtomicPrivateFile(reply, typeof answer === "string" ? answer : JSON.stringify(answer));
	if (isTypedRunQuestion(request) && runApprovalWithdrawn(runDir, generation, id)) rmSync(reply, { force: true });
}

export function runApprovalAnswer(runDir: string, generation: number, id: string): RunQuestionAnswer | undefined {
	try {
		const answer = readFileSync(file(runDir, generation, id, "answer"), "utf8");
		if (answer === "allow" || answer === "deny" || answer === "blocked") return answer;
		const choice: unknown = JSON.parse(answer);
		return Value.Check(dialogResponse, choice) ? choice : undefined;
	} catch {
		return undefined;
	}
}

export function withdrawRunApproval(
	runDir: string,
	generation: number,
	request: Pick<RunApprovalRequest, "id" | "kind">,
): void {
	const { id } = request;
	writeAtomicPrivateFile(file(runDir, generation, id, "withdrawn"), "");
	if (isTypedRunQuestion(request)) {
		rmSync(file(runDir, generation, id, "answer"), { force: true });
		rmSync(file(runDir, generation, id, "json"), { force: true });
	}
}

export function withdrawRunTextQuestions(runDir: string, generation: number): void {
	for (const request of readRunApprovalRequests(runDir, generation, false)) {
		if (isTypedRunQuestion(request)) withdrawRunApproval(runDir, generation, request);
	}
}

export const runApprovalWithdrawn = (runDir: string, generation: number, id: string) =>
	existsSync(file(runDir, generation, id, "withdrawn"));

type RunQuestionWithPath = RunQuestion & { path: string[] };

export type RelayRunQuestion = (question: RunQuestionWithPath, signal: AbortSignal) => Promise<RunQuestionAnswer>;

export async function relayRunQuestion(
	location: { runDir: string; generation: number },
	question: RunQuestionWithPath,
	signal: AbortSignal,
): Promise<RunQuestionAnswer> {
	if (signal.aborted) return "blocked";
	const { runDir, generation } = location;
	const id = randomUUID();
	const asked = Date.now();
	const request = { ...question, id };
	storeRunApprovalRequest(runDir, generation, request);
	try {
		while (!signal.aborted) {
			const answer = runApprovalAnswer(runDir, generation, id);
			if (answer) return answer;
			if (Date.now() - Math.max(asked, runApprovalSeenAt(runDir, generation, id)) > ORCHESTRATOR_ABSENT_AFTER_MS)
				break;
			await delay(APPROVAL_CHECK_MS, undefined, { signal }).catch(() => {});
		}
		return "blocked";
	} finally {
		withdrawRunApproval(runDir, generation, request);
	}
}
