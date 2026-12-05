import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	estimateTokens,
	type SessionHeader,
	SessionManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";

const MAX_HISTORY_TOKENS = 20_000;
const HISTORY_START = "[Copied conversation with your orchestrator. Use this as context for the task below.]\n\n";
const HISTORY_END = "\n[End of copied conversation]\n\n";

export type ForkSource = Pick<ExtensionContext["sessionManager"], "getBranch" | "getHeader" | "getSessionFile">;
type Branch = ReturnType<ForkSource["getBranch"]>;

export function captureFork(
	source: ForkSource,
	{ provider, systemPrompt, toolCallId }: { provider?: string; systemPrompt: string; toolCallId: string },
) {
	const branch = source.getBranch();
	const header = provider === "anthropic" && source.getSessionFile() ? source.getHeader() : undefined;
	return {
		...strippedForkContext(branch),
		systemPrompt,
		full: header
			? {
					snapshot: fullForkSnapshot(header, branch, toolCallId),
					version: VERSION,
					lastCopiedEntry: branch.at(-1)?.id,
				}
			: undefined,
	};
}

function fullForkSnapshot(header: SessionHeader, branch: Branch, toolCallId: string): string {
	const answered = new Set<string>();
	let assistant: AssistantMessage | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		if (entry.message.role === "toolResult") answered.add(entry.message.toolCallId);
		if (entry.message.role === "assistant") {
			assistant = entry.message;
			break;
		}
	}
	const session = SessionManager.inMemory(header.cwd, undefined, [header, ...branch]);
	for (const part of assistant?.content ?? []) {
		if (part.type !== "toolCall" || answered.has(part.id)) continue;
		const text =
			part.id === toolCallId
				? "This subagent call started you as a forked run. Your task follows in the next user message."
				: "This tool result is not available in the fork.";
		session.appendMessage({
			role: "toolResult",
			toolCallId: part.id,
			toolName: part.name,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.now(),
		});
	}
	return `${[header, ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function strippedForkContext(branch: Branch): { context: string; images?: ImageContent[] } {
	const copied: { line: string; images: ImageContent[] }[] = [];
	const cost = (content: string, images: ImageContent[] = []) =>
		estimateTokens({ role: "user", content: [{ type: "text", text: content }, ...images], timestamp: 0 });
	let remaining = MAX_HISTORY_TOKENS - cost(HISTORY_START + HISTORY_END);
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (message.role === "assistant" && message.stopReason !== "stop" && message.stopReason !== "length") continue;
		const content =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		const images =
			message.role === "user" && Array.isArray(message.content)
				? message.content.filter((part) => part.type === "image")
				: [];
		if (!content && !images.length) continue;
		const label = message.role === "user" ? "User: " : "Orchestrator: ";
		const attachments = images.length ? ` [attached images: ${images.length}]` : "";
		const line = `${label}${content}${attachments}\n\n`;
		const tokens = cost(line, images);
		if (tokens > remaining) break;
		copied.push({ line, images });
		remaining -= tokens;
	}
	if (!copied.length) return { context: "" };
	copied.reverse();
	const images = copied.flatMap((message) => message.images);
	return {
		context: HISTORY_START + copied.map((message) => message.line).join("") + HISTORY_END,
		...(images.length ? { images } : {}),
	};
}
