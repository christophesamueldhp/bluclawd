import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";

const RUN_PARAMETERS = Type.Object({
	agent: Type.Optional(
		Type.Union([
			Type.String(),
			Type.Object(
				{
					name: Type.String(),
					description: Type.String(),
					instructions: Type.String(),
					tools: Type.Optional(Type.Array(Type.String())),
					disallowedTools: Type.Optional(Type.Array(Type.String())),
					model: Type.Optional(Type.String()),
					thinkingLevel: Type.Optional(Type.String()),
				},
				{ additionalProperties: false },
			),
		]),
	),
	tools: Type.Optional(Type.Array(Type.String())),
	disallowedTools: Type.Optional(Type.Array(Type.String())),
	name: Type.Optional(Type.String()),
	task: Type.String(),
	cwd: Type.Optional(Type.String()),
	agentScope: Type.Optional(
		Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("both")], {
			description:
				'Saved roles: "user" includes bundled roles. "both" is default. Project roles require project trust.',
		}),
	),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(Type.String()),
	// Pi coerces typed arguments before Admission, including numeric strings and booleans.
	tokenBudget: Type.Optional(Type.Unknown()),
	background: Type.Optional(Type.Boolean()),
});

const TASK_ENTRY_KEYS = [
	"agent",
	"task",
	"name",
	"cwd",
	"model",
	"thinkingLevel",
	"tools",
	"disallowedTools",
	"tokenBudget",
] as const;
const run = RUN_PARAMETERS.properties;

export const SUBAGENT_TOOL_PARAMETERS = Type.Object({
	...run,
	task: Type.Optional(run.task),
	tasks: Type.Optional(
		Type.Array(
			Type.Object(
				{
					agent: run.agent,
					task: run.task,
					name: run.name,
					cwd: run.cwd,
					model: run.model,
					thinkingLevel: run.thinkingLevel,
					tokenBudget: run.tokenBudget,
					tools: run.tools,
					disallowedTools: run.disallowedTools,
					paths: Type.Optional(Type.Array(Type.String())),
				},
				{ additionalProperties: false },
			),
			{
				minItems: 1,
				description: "Batch of roles or forks in place of top-level agent and task. One Report after all settle.",
			},
		),
	),
	chain: Type.Optional(
		Type.Array(
			Type.Object(
				{
					agent: run.agent,
					resume: Type.Optional(
						Type.String({
							description:
								"Name of an earlier step. Keeps its session, context, role and workspace. Omit agent, name and cwd.",
						}),
					),
					task: run.task,
					name: run.name,
					cwd: run.cwd,
					model: run.model,
					thinkingLevel: run.thinkingLevel,
					tokenBudget: run.tokenBudget,
				},
				{ additionalProperties: false },
			),
			{
				minItems: 1,
				description:
					"Steps in place of top-level agent and task. Each starts after the previous step completes and gets its Report. Failure, cancellation or a blocker halts the Chain. A review that finds defects counts as completed. One combined Report on settlement.",
			},
		),
	),
});

export type LaunchParams = Static<typeof RUN_PARAMETERS>;
export type SubagentCallParams = Static<typeof SUBAGENT_TOOL_PARAMETERS>;
export type BatchLaunchParams = LaunchParams & Pick<NonNullable<SubagentCallParams["tasks"]>[number], "paths">;

export type ChainStep =
	| { readonly run: LaunchParams & { agent: NonNullable<LaunchParams["agent"]> } }
	| ({ readonly resume: number } & Readonly<Pick<LaunchParams, "task" | "model" | "thinkingLevel" | "tokenBudget">>);

export type SubagentInvocation =
	| { readonly ok: true; readonly run: LaunchParams }
	| { readonly ok: true; readonly tasks: BatchLaunchParams[] }
	| { readonly ok: true; readonly chain: ChainStep[] }
	| { readonly ok: false; readonly error: string };

export function subagentInvocation(params: SubagentCallParams): SubagentInvocation {
	const { tasks, chain, ...call } = params;
	if (tasks !== undefined && chain !== undefined) {
		return {
			ok: false,
			error: "`tasks` and `chain` are alternative shapes: give independent assignments as `tasks`, dependent steps as `chain`.",
		};
	}
	const shape = tasks !== undefined ? "tasks" : chain !== undefined ? "chain" : undefined;
	if (shape === undefined) {
		if (call.task === undefined) return { ok: false, error: "Missing required parameter: task" };
		return { ok: true, run: { ...call, task: call.task } };
	}
	const conflicting = TASK_ENTRY_KEYS.filter((key) => call[key] !== undefined).map((key) => `\`${key}\``);
	if (conflicting.length > 0) {
		return {
			ok: false,
			error: `\`${shape}\` and ${conflicting.join(", ")} are alternative shapes: set ${conflicting.join(", ")} in each entry of \`${shape}\` instead, or leave \`${shape}\` out.`,
		};
	}
	const { agentScope, background } = call;
	if (tasks !== undefined) {
		return { ok: true, tasks: tasks.map((entry) => ({ ...entry, agentScope, background })) };
	}
	const steps: ChainStep[] = [];
	for (const [i, { resume, ...step }] of (chain ?? []).entries()) {
		if (resume === undefined) {
			if (step.agent === undefined) {
				return {
					ok: false,
					error: `chain[${i}]: give a step either \`agent\` or \`resume\`. A chain step cannot fork.`,
				};
			}
			steps.push({ run: { ...step, agent: step.agent, agentScope, background } });
			continue;
		}
		const target = (chain ?? []).findIndex(
			(earlier, j) => j < i && earlier.resume === undefined && earlier.name?.trim() === resume.trim(),
		);
		if (target < 0) {
			return {
				ok: false,
				error: `chain[${i}]: \`resume\` names an earlier step of this chain by the name it was given, and no earlier step is named "${resume}".`,
			};
		}
		const resumed = (chain ?? [])[target];
		const differing = (["agent", "name", "cwd"] as const).filter((key) =>
			key === "name"
				? step.name !== undefined && step.name.trim() !== resumed.name?.trim()
				: step[key] !== undefined && !isDeepStrictEqual(step[key], resumed[key]),
		);
		if (differing.length > 0) {
			const fields = differing.map((key) => `\`${key}\``).join(", ");
			return {
				ok: false,
				error: `chain[${i}]: a step that resumes an earlier one goes on with its role, name and cwd, and its ${fields} ${differing.length > 1 ? "differ" : "differs"} from chain[${target}]'s ("${resume}"): leave out ${fields}.`,
			};
		}
		const { task, model, thinkingLevel, tokenBudget } = step;
		steps.push({
			resume: target,
			task,
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(tokenBudget !== undefined ? { tokenBudget } : {}),
		});
	}
	return { ok: true, chain: steps };
}
