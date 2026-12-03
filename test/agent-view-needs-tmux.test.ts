import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionUIContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrchestratorClient } from "../daemon/orchestrator-client.ts";
import { FOREGROUND_PANE_ENV, PANE_ENV, RUN_PANE_ENV, Tmux } from "../daemon/tmux.ts";
import agentView from "../ext/agent-view/index.ts";
import { waitFor } from "./helpers/wait-for.ts";

const paths: string[] = [];
const needsTmux = "Agent view needs tmux — install it (brew install tmux) and start pi again";

function pathWith(version?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "bluclawd-path-"));
	paths.push(dir);
	if (version) {
		writeFileSync(join(dir, "calls"), "");
		writeFileSync(
			join(dir, "tmux"),
			`#!/bin/sh\nif [ "$1" = '-V' ]; then echo 'tmux ${version}'; else echo "$*" >> '${join(dir, "calls")}'; fi\n`,
			{ mode: 0o755 },
		);
	}
	return dir;
}

function createView(sessionManager = SessionManager.inMemory()) {
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
	agentView({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers[event] = handler;
		},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands[name] = def;
		},
	} as never);
	const notes: string[] = [];
	const status: string[] = [];
	const editor = { text: "" };
	let onKey: Parameters<ExtensionUIContext["onTerminalInput"]>[0] | undefined;
	let overlay: Component | undefined;
	const quit = vi.fn();
	const tui = {
		requestRender: () => {},
		terminal: { rows: 40, columns: 100 },
		hasOverlay: () => !!overlay,
		getFocusedComponent: () => overlay ?? { getText: () => editor.text },
	};
	const ctx = {
		mode: "tui",
		cwd: "/p",
		sessionManager,
		isIdle: () => true,
		shutdown: quit,
		ui: {
			theme: { fg: (_c: string, t: string) => t, getColorMode: () => "256" },
			notify: (text: string) => notes.push(text),
			setStatus: (key: string) => status.push(key),
			getEditorText: () => editor.text,
			setEditorText: (text: string) => {
				editor.text = text;
			},
			onTerminalInput: (handler: typeof onKey) => {
				onKey = handler;
				return () => {
					onKey = undefined;
				};
			},
			setWidget: (_key: string, factory?: (tui: unknown) => unknown) => factory?.(tui),
			addAutocompleteProvider: () => {},
			setTitle: () => {},
			custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => Component) =>
				new Promise<void>((resolve) => {
					overlay = factory(tui, undefined, undefined, () => {
						overlay = undefined;
						resolve();
					});
				}),
		},
	};
	return {
		notes,
		status,
		editor,
		quit,
		start: (reason = "startup", session = ctx.sessionManager) => {
			ctx.sessionManager = session;
			return handlers.session_start({ reason }, ctx);
		},
		stop: () => handlers.session_shutdown({ reason: "reload" }, ctx),
		command: () => commands["agent-view"].handler("", ctx),
		press: (key: string) => {
			const result = onKey?.(key);
			if (!result?.consume) overlay?.handleInput?.(result?.data ?? key);
			return result;
		},
		leave: async () => {
			const shown = commands["agent-view"].handler("", ctx);
			await waitFor(() => expect(overlay).toBeDefined());
			for (const key of "exit\r") overlay?.handleInput?.(key);
			await shown;
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("leaving agent view", () => {
	function startInPane(pane: string) {
		const path = pathWith("3.3");
		vi.stubEnv("PATH", path);
		vi.stubEnv("PI_SERVER_DIR", path);
		vi.stubEnv(PANE_ENV, pane);
		vi.stubEnv(FOREGROUND_PANE_ENV, "1");
		vi.stubEnv(RUN_PANE_ENV, "1");
		vi.spyOn(OrchestratorClient.prototype, "list").mockResolvedValue([]);
		vi.spyOn(OrchestratorClient.prototype, "ensureDaemon").mockResolvedValue(false);
		return () => readFileSync(join(path, "calls"), "utf8");
	}

	function nonemptySession() {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "Any task", timestamp: 1 });
		return session;
	}

	it("ends the idle session that started in the terminal, including after reload", async () => {
		const calls = startInPane("pi-reloaded");
		const session = nonemptySession();
		const first = createView(session);
		await first.start();
		await first.stop();

		const reloaded = createView(session);
		try {
			await reloaded.start("reload");
			await reloaded.leave();
			expect(reloaded.quit).toHaveBeenCalledOnce();
			expect(calls()).not.toContain("detach-client");
		} finally {
			await reloaded.stop();
		}
	});

	it.each(["new", "resume"])("leaves a replacement session running after %s", async (reason) => {
		const calls = startInPane(`pi-${reason}`);
		const first = createView(nonemptySession());
		await first.start();
		await first.stop();

		const next = createView(nonemptySession());
		try {
			await next.start(reason);
			await next.leave();
			expect(next.quit).not.toHaveBeenCalled();
			const tmuxCalls = calls().split("\n");
			const detachAt = tmuxCalls.findIndex((line) => line.endsWith(" detach-client"));
			expect(detachAt).toBeGreaterThan(0);
			const finalHook = tmuxCalls
				.slice(0, detachAt)
				.filter((line) => line.includes(" set-hook "))
				.at(-1);
			expect(finalHook).toContain("set-hook -u");
		} finally {
			await next.stop();
		}
	});
});

describe("agent view needs tmux", () => {
	it("without tmux it says so once and lists nothing; ← says so again", async () => {
		vi.stubEnv("PATH", pathWith());
		vi.stubEnv("BLUCLAWD_PANE", "");
		const view = createView();
		await view.start();
		await view.start();
		expect(view.notes).toEqual([needsTmux]);
		expect(view.status).toEqual([]);
		await view.command();
		view.press("\x1b[D");
		expect(view.notes).toEqual([needsTmux, needsTmux, needsTmux]);
	});

	it("accepts a supported tmux development build", () => {
		vi.stubEnv("PATH", pathWith("next-3.6"));
		expect(Tmux.available()).toBe(true);
	});

	it("BLUCLAWD_TMUX=0 no longer turns tmux off", () => {
		vi.stubEnv("PATH", pathWith("3.5"));
		vi.stubEnv("BLUCLAWD_TMUX", "0");
		expect(Tmux.available()).toBe(true);
	});

	it.each(["2.10", "3.2a"])("refuses tmux %s and reports the same version on ← and /agent-view", async (version) => {
		vi.stubEnv("PATH", pathWith(version));
		vi.stubEnv("BLUCLAWD_PANE", "");
		const view = createView();
		await view.start();
		const warning = `Agent view needs tmux 3.3 or newer (found ${version})`;
		expect(view.notes).toEqual([warning]);
		await view.command();
		view.press("\x1b[D");
		expect(view.notes).toEqual([warning, warning, warning]);
	});
});

it.each(["exit", "Exit", "QUIT", ":wq!", "/EXIT"])("%s submits /quit outside tmux", async (word) => {
	vi.stubEnv("PATH", pathWith());
	vi.stubEnv("BLUCLAWD_PANE", "");
	const view = createView();
	await view.start();
	view.editor.text = word;
	expect(view.press("\r")).toBeUndefined();
	expect(view.editor.text).toBe("/quit");
});
