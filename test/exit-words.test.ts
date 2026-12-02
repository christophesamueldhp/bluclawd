import { describe, expect, it } from "vitest";
import { isQuitAlias } from "../ext/agent-view/agent-view.ts";

describe("exit words", () => {
	it("an exit word or /exit alone at the prompt stands for /quit", () => {
		for (const text of ["exit", "quit", ":q", ":q!", ":wq", ":wq!", "/exit", "  Exit  ", "QUIT", ":WQ!", "/EXIT"]) {
			expect(isQuitAlias(text)).toBe(true);
		}
	});

	it("anything else is left to the editor", () => {
		for (const text of ["", "exit now", "!exit", "/exit now", "/quit"]) {
			expect(isQuitAlias(text)).toBe(false);
		}
	});
});
