import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const NESTED_WORK_EVENT = "bluclawd:nested-runs-working";
export const NESTED_WORK_STATUS = "bluclawd-nested-runs";
export const RPC_PROVIDER_EXTENSIONS_ENV = "BLUCLAWD_RPC_PROVIDER_EXTENSIONS";
export const RUN_OWNER_ENV = "BLUCLAWD_RUN_OWNER";
export const RUN_SLOT_ENV = "BLUCLAWD_RUN_SLOT";
export const DELEGATE_TOOL = "subagent";
export const NESTED_RUN_CONTROLS = ["subagent_resume", "subagent_stop"];

export const runOwnerSchema = Type.Object({ runDir: Type.String(), generation: Type.Integer({ minimum: 0 }) });
export type RunOwner = Static<typeof runOwnerSchema>;

export function currentRunOwner(): RunOwner | undefined {
	try {
		const owner: unknown = JSON.parse(process.env[RUN_OWNER_ENV] ?? "null");
		return Value.Check(runOwnerSchema, owner) ? owner : undefined;
	} catch {
		return undefined;
	}
}
