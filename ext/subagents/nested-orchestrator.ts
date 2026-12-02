import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDefinitionLocation } from "./generation-state.ts";
import { createSubagentsExtension } from "./index.ts";
import { RUN_DEFINITION_FLAG, registerRunTools } from "./rpc-child.ts";
import { relayRunQuestion } from "./run-approvals.ts";

export default function nestedOrchestrator(pi: ExtensionAPI): void {
	createSubagentsExtension({
		runPolicy: registerRunTools(pi),
		relayQuestion: async (request, signal) => {
			const location = runDefinitionLocation(pi.getFlag(RUN_DEFINITION_FLAG));
			return location ? relayRunQuestion(location, request, signal) : "blocked";
		},
	})(pi);
}
