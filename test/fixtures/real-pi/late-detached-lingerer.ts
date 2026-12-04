import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import lingerer from "./detached-lingerer.ts";

export default function lateLingerer(pi: ExtensionAPI): void {
	pi.on("message_end", ({ message }) => {
		if (message.role === "assistant" && message.stopReason === "stop") lingerer();
	});
}
