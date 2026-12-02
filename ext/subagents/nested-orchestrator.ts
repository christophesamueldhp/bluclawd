import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSubagentsExtension } from "./index.ts";
import { registerRunTools } from "./rpc-child.ts";

export default function nestedOrchestrator(pi: ExtensionAPI): void {
	createSubagentsExtension({ runPolicy: registerRunTools(pi) })(pi);
}
