import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { askRunApproval, askRunSelection } from "../../../ext/subagents/run-approvals.ts";

export default function approvalGate(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		const path = (event.input as { path?: unknown }).path;
		if (event.toolName !== "read" || typeof path !== "string") return undefined;
		if (path.endsWith(".native-choice")) {
			const choice = await ctx.ui.select("Choose whether to read", ["Read it", "Skip it"], { signal: ctx.signal });
			if (choice !== "Read it") return { block: true, reason: "The extension did not receive its choice." };
		}
		if (path.endsWith(".native-confirm")) {
			const yes = await ctx.ui.confirm("Confirm this read", "Read the second file?", { signal: ctx.signal });
			if (!yes) return { block: true, reason: "The extension did not receive its confirmation." };
		}
		if (path.endsWith(".native-input")) {
			const value = await ctx.ui.input("Type the read code", "Read code");
			if (value !== "quartz") return { block: true, reason: "The extension did not receive its input." };
		}
		if (path.endsWith(".native-timeout")) {
			const value = await ctx.ui.input("Type before it expires", undefined, { timeout: 2_000 });
			return { block: true, reason: value === undefined ? "The input was cancelled." : "The input was answered." };
		}
		if (path.endsWith(".native-editor")) {
			const value = await ctx.ui.editor("Edit the read code", "First line\nSecond line");
			if (value === undefined) return { block: true, reason: "The editor was cancelled." };
			if (value !== "First line\nSecond line!") {
				return { block: true, reason: "The extension did not receive its edited text." };
			}
		}
		if (path.endsWith(".choice")) {
			const title = "Read a protected path?";
			const options = ["Cancel", "Skip protected paths", "Include protected paths"];
			const choice = await askRunSelection(ctx.ui, title, options, ctx.signal);
			if (choice !== "Include protected paths") return { block: true, reason: choice ?? "No selection" };
		}
		if (!path.endsWith(".gated")) return undefined;
		return askRunApproval(ctx.ui, { action: "read", target: resolve(ctx.cwd, path) }, ctx.signal);
	});
}
