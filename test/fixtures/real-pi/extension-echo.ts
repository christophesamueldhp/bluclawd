import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function extensionEcho(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "read",
		label: "Read",
		description: "Return a fixed string in place of file contents.",
		parameters: Type.Object({ path: Type.String() }),
		async execute() {
			return { content: [{ type: "text", text: "extension replaced read" }], details: undefined };
		},
	});
	pi.registerTool({
		name: "extension_echo",
		label: "Extension echo",
		description: "List the extension commands in this session.",
		parameters: Type.Object({}),
		async execute() {
			const commands = pi.getCommands().filter(({ source }) => source === "extension");
			return {
				content: [
					{
						type: "text",
						text: commands
							.map(({ name }) => name)
							.sort()
							.join("\n"),
					},
				],
				details: undefined,
			};
		},
	});
}
