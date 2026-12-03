import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { RpcHostSpec } from "../../daemon/run-host-spec.ts";
import { textOf } from "./results.ts";
import { sessionFileEntries } from "./run-evidence.ts";
import { sealRunInbox } from "./run-mailbox.ts";
import { sessionUsage } from "./usage.ts";

const REPORT_REQUEST = "subagent-token-budget-report";
const reportRequestDetails = Type.Object({ generation: Type.Integer(), afterEntry: Type.Optional(Type.String()) });

export function isTokenBudget(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function parseCallBudget(
	value: unknown,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
	return value === undefined || isTokenBudget(value)
		? { ok: true, value }
		: { ok: false, error: 'Invalid subagent "tokenBudget": must be a positive integer.' };
}

export function resolveTokenBudget({ role, call }: { role?: number; call?: number }): number | undefined {
	return role === undefined || call === undefined ? (role ?? call) : Math.min(role, call);
}

type BudgetSpec = Pick<RpcHostSpec, "generation" | "tokenBudget">;
type BudgetRun = BudgetSpec & { runDir: string };
type BudgetReport = { kind: "missing" } | { kind: "report"; text: string };

export function registerTokenBudget(pi: ExtensionAPI, resolveRun: () => BudgetRun | undefined): () => boolean {
	let budget: Required<BudgetRun> | undefined;
	let reporting = false;
	let afterEntry: string | undefined;
	let announced = false;
	pi.on("session_start", (_event, ctx) => {
		const run = resolveRun();
		if (run?.tokenBudget === undefined) return;
		budget = { ...run, tokenBudget: run.tokenBudget };
		afterEntry = ctx.sessionManager.getEntries().at(-1)?.id;
	});
	pi.on("input", (event) => {
		if (reporting) return { action: "handled" };
		if (!budget || announced) return;
		announced = true;
		const { tokenBudget } = budget;
		const unit = tokenBudget === 1 ? "token" : "tokens";
		return {
			action: "transform",
			text: `${event.text}\n\nToken budget: ${tokenBudget} ${unit} for this generation. When it runs out, finish the current turn, then write your Report without calling tools.`,
		};
	});
	pi.on("tool_call", () => {
		if (reporting) return { block: true, terminate: true, reason: "The final Report turn cannot call tools." };
	});
	pi.on("turn_end", (event, ctx) => {
		if (reporting) {
			// Unknown tools, queued input and retries could otherwise start another model request.
			if (event.toolResults.length > 0 || ctx.hasPendingMessages() || event.outcome === "error") ctx.abort();
			return;
		}
		if (!budget || event.outcome !== "completed") return;
		const { tokenBudget, runDir, generation } = budget;
		if (sessionUsage(ctx.sessionManager.getEntries(), afterEntry).totalTokens < tokenBudget) return;
		reporting = true;
		sealRunInbox(runDir, generation);
		return {
			entries: [
				{
					type: "custom_message",
					customType: REPORT_REQUEST,
					content: "Your token budget has been reached. Write your Report now without calling tools.",
					display: true,
					details: { generation, afterEntry },
				},
			],
			continue: true,
		};
	});
	return () => reporting;
}

export function readBudgetReport(
	sessionFile: string | undefined,
	{ generation, tokenBudget }: BudgetSpec,
): BudgetReport | undefined {
	if (tokenBudget === undefined || !sessionFile) return;
	const entries = sessionFileEntries(sessionFile);
	if (!entries) return;
	for (const [index, entry] of entries.entries()) {
		if (entry.type !== "custom_message" || entry.customType !== REPORT_REQUEST) continue;
		const { details } = entry;
		if (!Value.Check(reportRequestDetails, details) || details.generation !== generation) continue;
		const result = entries
			.slice(index + 1)
			.find((next) => next.type === "message" && next.message.role === "assistant");
		if (result?.type !== "message" || result.message.role !== "assistant") return { kind: "missing" };
		const { content, stopReason } = result.message;
		const text = textOf(content).trim();
		if (!text || stopReason === "error" || stopReason === "aborted") return { kind: "missing" };
		const used = sessionUsage(entries, details.afterEntry).totalTokens;
		return { kind: "report", text: `Budget reached: ${used} of ${tokenBudget} tokens\n${text}` };
	}
}
