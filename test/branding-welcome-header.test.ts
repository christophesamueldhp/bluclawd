import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	ExtensionRunner,
	type ExtensionUIContext,
	initTheme,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { FRAME_MS, SEQUENCES } from "../ext/_shared/mascot.ts";
import branding from "../ext/branding/index.ts";
import {
	type Clock,
	elidePath,
	MascotPlayer,
	pickEntrance,
	WelcomeHeader,
	type WelcomeHeaderInfo,
	welcomeLines,
} from "../ext/branding/welcome-header.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

const info: WelcomeHeaderInfo = {
	version: "0.84.3",
	model: "Kimi K2.6",
	effort: "high",
	provider: "OpenCode Go",
	cwd: "~/Desktop/Project/bluclawd",
};

describe("branding startup", () => {
	it.each([
		{ global: true, project: undefined, showHeader: false },
		{ global: "header", project: undefined, showHeader: true },
		{ global: undefined, project: undefined, showHeader: true },
		{ global: "header", project: true, showHeader: false },
		{ global: true, project: "header", showHeader: true },
	])(
		"uses quietStartup from global ($global) and project ($project) settings",
		async ({ global, project, showHeader }) => {
			const cwd = mkdtempSync(join(tmpdir(), "bluclawd-branding-"));
			const agentDir = join(cwd, "agent");
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			try {
				mkdirSync(agentDir);
				mkdirSync(join(cwd, ".pi"));
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ quietStartup: global }));
				writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ quietStartup: project }));

				const loader = new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager: SettingsManager.create(cwd, agentDir),
					extensionFactories: [{ name: "branding", factory: branding }],
					noExtensions: true,
				});
				await loader.reload();
				const { extensions, runtime, errors } = loader.getExtensions();
				expect(errors).toEqual([]);
				const models = await ModelRuntime.create({ allowModelNetwork: false });
				const runner = new ExtensionRunner(
					extensions,
					runtime,
					cwd,
					SessionManager.inMemory(cwd),
					new ModelRegistry(models),
				);
				const onError = vi.fn();
				runner.onError(onError);
				initTheme("dark", false);
				const ui = runner.getUIContext();
				const tui = new TuiAltScreen(new ProcessTerminal());
				const requestRender = vi.spyOn(tui, "requestRender").mockImplementation(() => {});
				const setHeader = vi.fn<ExtensionUIContext["setHeader"]>((factory) => {
					factory?.(tui, ui.theme);
				});
				runner.setUIContext({ ...ui, setHeader }, "tui");
				vi.useFakeTimers();
				await runner.emit({ type: "session_start", reason: "startup" });
				vi.advanceTimersByTime(FRAME_MS);
				expect(onError).not.toHaveBeenCalled();
				expect.soft(setHeader).toHaveBeenCalledTimes(showHeader ? 1 : 0);
				expect(requestRender).toHaveBeenCalledTimes(showHeader ? 1 : 0);
			} finally {
				vi.useRealTimers();
				vi.unstubAllEnvs();
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);
});

describe("welcomeLines", () => {
	it("draws bluclawd's three lines: bold name + faint version, model · billing, cwd", () => {
		const lines = welcomeLines(info, 120, 12);
		expect(lines.map(plain)).toEqual([
			"bluclawd v0.84.3",
			"Kimi K2.6 with high effort · OpenCode Go",
			"~/Desktop/Project/bluclawd",
		]);
		expect(lines[0]).toBe("\x1b[1mbluclawd\x1b[22m \x1b[2mv0.84.3\x1b[22m");
		expect(lines[1]!.startsWith("\x1b[2m")).toBe(true);
	});

	it("splits model and billing when they do not fit on one line, then elides the cwd", () => {
		const mascotCells = 12;
		const cellsBesideMascotAndText = 5;
		const textCellsShortOfOneLine = 33;
		const columns = mascotCells + cellsBesideMascotAndText + textCellsShortOfOneLine;
		const lines = welcomeLines(info, columns, mascotCells).map(plain);
		expect(lines).toEqual([
			"bluclawd v0.84.3",
			"Kimi K2.6 with high effort",
			"OpenCode Go",
			"~/Desktop/Project/bluclawd",
		]);
		expect(
			welcomeLines({ ...info, cwd: "~/a/very/long/path/to/some/deep/project" }, 30, 12)
				.map(plain)
				.at(-1),
		).toBe("~/…/deep/project");
	});

	it("leaves out the effort without a thinking level and the model line without a model", () => {
		expect(welcomeLines({ ...info, effort: undefined }, 120, 12).map(plain)[1]).toBe("Kimi K2.6 · OpenCode Go");
		expect(welcomeLines({ ...info, model: undefined }, 120, 12).map(plain)).toEqual([
			"bluclawd v0.84.3",
			"~/Desktop/Project/bluclawd",
		]);
	});
});

describe("elidePath", () => {
	it("keeps the first and last segments and as many middle ones as fit", () => {
		expect(elidePath("~/Desktop/Project/bluclawd", 40)).toBe("~/Desktop/Project/bluclawd");
		expect(elidePath("~/Desktop/Project/bluclawd", 22)).toBe("~/…/Project/bluclawd");
		expect(elidePath("~/Desktop/Project/bluclawd", 15)).toBe("~/…/bluclawd");
		expect(elidePath("~/Desktop/Project/bluclawd", 10)).toBe("…/bluclawd");
		expect(elidePath("/usr/local/share/a-very-long-leaf", 12)).toBe("/a-very-lon…");
	});
});

describe("entrance", () => {
	const base = { fullscreen: true, reducedMotion: false, startup: true, random: () => 0 };

	it("plays on every launch from the terminal, in the fullscreen renderer, without reduced motion", () => {
		expect(pickEntrance(base)).toBe("skip");
		expect(pickEntrance({ ...base, startup: false })).toBeUndefined();
		expect(pickEntrance({ ...base, fullscreen: false })).toBeUndefined();
		expect(pickEntrance({ ...base, reducedMotion: true })).toBeUndefined();
	});

	it("picks among skip, jump, look, spin and wave", () => {
		const picks = [0, 0.2, 0.4, 0.6, 0.8].map((r) => pickEntrance({ ...base, random: () => r }));
		expect(picks).toEqual(["skip", "jump", "look", "spin", "wave"]);
	});
});

function fakeClock() {
	const pending = new Map<number, { fn: () => void; ms: number }>();
	let next = 0;
	const clock: Clock = {
		setTimeout: (fn, ms) => {
			pending.set(++next, { fn, ms });
			return next;
		},
		clearTimeout: (handle) => pending.delete(handle as number),
	};
	const tick = () => {
		const [id, timer] = [...pending.entries()][0] ?? [];
		if (id === undefined || !timer) return false;
		pending.delete(id);
		expect(timer.ms).toBe(FRAME_MS);
		timer.fn();
		return true;
	};
	return { clock, tick, pending };
}

describe("MascotPlayer", () => {
	it("holds two frames, plays the sequence once at 60 ms a frame, then rests on its last frame", () => {
		const { clock, tick } = fakeClock();
		let renders = 0;
		const player = new MascotPlayer("jump", () => renders++, clock);
		const seen = [player.frame];
		while (tick()) seen.push(player.frame);
		expect(seen).toEqual([{ pose: "default", crouchRows: 0 }, { pose: "default", crouchRows: 0 }, ...SEQUENCES.jump]);
		expect(renders).toBe(seen.length - 1);
		expect(player.playing).toBe(false);
	});

	it("stays at rest without a sequence, and stops on dispose", () => {
		const { clock, pending } = fakeClock();
		expect(new MascotPlayer(undefined, () => {}, clock).playing).toBe(false);
		const player = new MascotPlayer("look", () => {}, clock);
		expect(pending.size).toBe(1);
		player.dispose();
		expect(pending.size).toBe(0);
		expect(player.playing).toBe(false);
	});

	it("calls onEnd once, when the sequence ends or is disposed before", () => {
		const { clock, tick } = fakeClock();
		let ended = 0;
		const end = () => ended++;
		const finished = new MascotPlayer("look", () => {}, clock, end);
		while (tick()) expect(ended).toBe(finished.playing ? 0 : 1);
		finished.dispose();
		expect(ended).toBe(1);
		const cut = new MascotPlayer("look", () => {}, clock, end);
		cut.dispose();
		cut.dispose();
		expect(ended).toBe(2);
		new MascotPlayer(undefined, () => {}, clock, end).dispose();
		expect(ended).toBe(2);
	});
});

describe("WelcomeHeader", () => {
	const header = (glyphs: "octant" | "halfblock") =>
		new WelcomeHeader(
			glyphs,
			new MascotPlayer(undefined, () => {}),
			() => info,
			(t) => t,
		);

	it("centers three text lines on the 4-line octant mascot, rounding half up like Yoga", () => {
		const lines = header("octant")
			.render(120)
			.map((line) => plain(line).trimEnd());
		expect(lines).toHaveLength(4);
		expect(lines[0]).toBe("   ▗▄▟█▙▄▖");
		expect(lines[1]).toBe(" ▄██▀███▀██▄  bluclawd v0.84.3");
		expect(lines[3]).toBe("   🮅𜴡𜴍 𜴡𜴍🮅    ~/Desktop/Project/bluclawd");
	});

	it("centers them on the 8-line half-block mascot too, and never exceeds the width", () => {
		const lines = header("halfblock").render(120).map(plain);
		expect(lines).toHaveLength(8);
		expect(lines.findIndex((line) => line.includes("bluclawd v"))).toBe(3);
		for (const width of [30, 20, 12]) {
			for (const line of header("octant").render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps its height and the text in place through every crouch of an entrance", () => {
		for (const glyphs of ["octant", "halfblock"] as const) {
			for (const sequence of ["jump", "skip"] as const) {
				const { clock, tick } = fakeClock();
				const player = new MascotPlayer(sequence, () => {}, clock);
				const playing = new WelcomeHeader(
					glyphs,
					player,
					() => info,
					(t) => t,
				);
				const shapes = new Set<string>();
				do {
					if (!player.playing) break;
					const lines = playing.render(120).map(plain);
					shapes.add(`${lines.length}:${lines.findIndex((line) => line.includes("bluclawd v"))}`);
				} while (tick());
				expect([...shapes], `${glyphs} ${sequence}`).toHaveLength(1);
			}
		}
	});
});
