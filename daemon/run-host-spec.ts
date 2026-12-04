import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { writeAtomicPrivateFile } from "./private-file.ts";

export const runOwnerSchema = Type.Object({ runDir: Type.String(), generation: Type.Integer({ minimum: 0 }) });
export type RunOwner = Static<typeof runOwnerSchema>;

const rpcHostSpecSchema = Type.Object({
	args: Type.Array(Type.String()),
	cwd: Type.String(),
	agentDir: Type.String(),
	prompt: Type.String(),
	paneInputNotice: Type.Optional(Type.String()),
	promptImages: Type.Optional(
		Type.Array(
			Type.Object({
				type: Type.Literal("image"),
				mimeType: Type.String(),
				data: Type.String(),
			}),
		),
	),
	model: Type.Object({ provider: Type.String(), id: Type.String(), thinkingLevel: Type.String() }),
	generation: Type.Integer({ minimum: 0 }),
	tokenBudget: Type.Optional(Type.Integer({ minimum: 1 })),
	sessionFile: Type.Optional(Type.String()),
	fork: Type.Optional(
		Type.Object({
			systemPrompt: Type.String(),
			full: Type.Optional(Type.Object({ source: Type.String(), version: Type.String(), task: Type.String() })),
		}),
	),
	orchestrates: Type.Optional(Type.Literal(true)),
	owner: Type.Optional(runOwnerSchema),
	contained: Type.Optional(Type.Literal(true)),
	worktreeProvisioned: Type.Optional(Type.Literal(true)),
	pane: Type.Optional(Type.Object({ session: Type.String(), parent: Type.String() })),
});

export type RpcHostSpec = Static<typeof rpcHostSpecSchema>;

const specPath = (runDir: string) => join(runDir, "rpc-spec.json");
export const claimPath = (runDir: string, generation: number) => join(runDir, "hosts", String(generation));

export function claimedHost(runDir: string, generation: number): number | undefined {
	try {
		const pid = Number(readFileSync(claimPath(runDir, generation), "utf8"));
		return pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

export function readHostSpec(runDir: string): RpcHostSpec {
	const path = specPath(runDir);
	const spec: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!Value.Check(rpcHostSpecSchema, spec)) throw new Error(`${path} is not a run's spec`);
	return spec;
}

export function storeLaunch(runDir: string, spec: RpcHostSpec): void {
	writeAtomicPrivateFile(specPath(runDir), JSON.stringify(spec));
}

export function updateQueuedLaunch({
	runDir,
	generation,
	args,
	pane,
}: {
	runDir: string;
	generation: number;
	args: string[];
	pane: RpcHostSpec["pane"];
}): void {
	const spec = readHostSpec(runDir);
	if (spec.generation !== generation || claimedHost(runDir, generation)) {
		throw new Error(`generation ${generation} is no longer queued in ${runDir}`);
	}
	storeLaunch(runDir, { ...spec, args, pane });
}
