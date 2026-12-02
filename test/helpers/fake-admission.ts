import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AdmissionContext,
	AdmissionResult,
	Checked,
	LaunchRequest,
	RunAdmission,
} from "../../ext/subagents/admission.ts";
import type { SubagentRunRecord } from "../../ext/subagents/runs.ts";
import { storeRunReport, subagentRunDir } from "../../ext/subagents/storage.ts";

export const SESSION = "session-1";

export interface RunPlan {
	report?: string;
	error?: string;
	refuse?: string;
	refuseLate?: string;
	throwLate?: string;
	hold?: true;
	resumed?: RunPlan;
}

export function fakeAdmission(plans: Record<string, RunPlan>) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "bc-settling-")));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	const runs = new Map<string, SubagentRunRecord>();
	const finals = new Map<string, (record: SubagentRunRecord) => void>();
	const held = new Map<string, () => void>();
	const admitted: { name: string; task: string; generation: number }[] = [];
	let seq = 0;

	const finish = (runId: string, extra: Partial<SubagentRunRecord>) => {
		const current = runs.get(runId);
		if (!current || current.status === "closed" || current.status === "cancelled") return;
		const record = { ...current, ...extra, endedAt: Date.now() } as SubagentRunRecord;
		runs.set(runId, record);
		finals.get(runId)?.(record);
	};
	const complete = (runId: string, plan: RunPlan) => {
		const record = runs.get(runId);
		if (!record || record.status !== "running") return;
		if (plan.report !== undefined) {
			storeRunReport(subagentRunDir(agentDir, SESSION, runId), {
				text: plan.report,
				outcome: plan.error ? { status: "failed", error: plan.error } : { status: "completed" },
				generation: record.generation,
			});
		}
		finish(runId, { status: "closed" });
	};
	const start = (record: SubagentRunRecord, plan: RunPlan): AdmissionResult => {
		runs.set(record.runId, record);
		const completion = new Promise<Readonly<SubagentRunRecord>>((resolve) => finals.set(record.runId, resolve));
		const go = () => complete(record.runId, plan);
		if (plan.hold) held.set(`${record.name}#${record.generation}`, go);
		else setTimeout(go, 0);
		return { ok: true, handle: { runId: record.runId, record, completion } };
	};

	const admits = new WeakMap<Checked, () => AdmissionResult>();
	const admission: Pick<RunAdmission, "check" | "admit" | "launch" | "resume"> = {
		check: async (request, ctx) => {
			const { params } = request;
			const name = params.name ?? String(params.agent);
			const plan = plans[name] ?? {};
			if (plan.refuse) return { ok: false, error: plan.refuse };
			const checked: Checked = { cwd: ctx.cwd, root: ctx.cwd, writes: false };
			admits.set(checked, () => admit(request, ctx, name, plan));
			return { ok: true, checked };
		},
		admit: (checked) => {
			const admitted = admits.get(checked);
			if (!admitted) throw new Error("admitted twice");
			admits.delete(checked);
			return admitted();
		},
		launch: async (request, ctx) => {
			const checked = await admission.check(request, ctx);
			return checked.ok ? admission.admit(checked.checked) : checked;
		},
		resume: async (run, instruction) => {
			const plan = plans[run.name ?? ""]?.resumed ?? {};
			if (plan.refuse) return { ok: false, error: plan.refuse };
			const generation = run.generation + 1;
			admitted.push({ name: run.name ?? "", task: "typed" in instruction ? "" : instruction.text(), generation });
			return start({ ...run, generation, status: "running", startedAt: Date.now() } as SubagentRunRecord, plan);
		},
	};
	function admit(request: LaunchRequest, ctx: AdmissionContext, name: string, plan: RunPlan): AdmissionResult {
		const { params } = request;
		if (plan.refuseLate) return { ok: false, error: plan.refuseLate };
		if (plan.throwLate) throw new Error(plan.throwLate);
		admitted.push({ name, task: params.task, generation: 0 });
		const runId = request.runId ?? `sub_${++seq}`;
		return start(
			{
				runId,
				parentSessionId: SESSION,
				sessionEpoch: 1,
				parentTurnId: request.parentTurnId,
				originToolCallId: request.toolCallId,
				name,
				generation: 0,
				backend: "rpc",
				agentName: String(params.agent),
				provider: "faux",
				modelId: "faux-1",
				thinkingLevel: "off",
				cwd: ctx.cwd,
				taskSummary: params.task,
				admittedAt: Date.now(),
				startedAt: Date.now(),
				deliveryMode: params.background ? "background" : "foreground",
				...request.group,
				status: "running",
				backgroundDeliveryAttempted: false,
			} as SubagentRunRecord,
			plan,
		);
	}

	const ctx = {
		cwd,
		mode: "tui",
		getSystemPrompt: () => "",
		sessionManager: {
			getSessionId: () => SESSION,
			getLeafId: () => "leaf",
			getBranch: () => [],
			getHeader: () => null,
			getSessionFile: () => undefined,
		},
	} as unknown as AdmissionContext;

	return {
		agentDir,
		ctx,
		admission,
		admitted,
		getRun: (runId: string): Readonly<SubagentRunRecord> | undefined => runs.get(runId),
		release: (name: string, generation = 0) => held.get(`${name}#${generation}`)?.(),
		working: (name: string, generation = 0) =>
			[...runs.values()].some(
				(run) => run.name === name && run.generation === generation && run.status === "running",
			),
		cancel: (runId: string, reason = "Cancelled by its call") =>
			finish(runId, { status: "cancelled", stopSource: "caller", stopReason: reason }),
		whenFinal: (runId: string): Promise<Readonly<SubagentRunRecord>> | undefined => {
			const run = runs.get(runId);
			if (!run) return undefined;
			if (run.status === "closed" || run.status === "cancelled") return Promise.resolve(run);
			return new Promise((resolve) => {
				const earlier = finals.get(runId);
				finals.set(runId, (record) => {
					earlier?.(record);
					resolve(record);
				});
			});
		},
		stable: (text: string) =>
			[...runs.values()]
				.reduce((stable, run) => stable.replaceAll(run.runId, `sub_${run.name}`), text.replaceAll(root, "<root>"))
				.replace(/(chain|batch)_[0-9a-f]{8}/g, "$1_ID"),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}
