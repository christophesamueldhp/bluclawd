import { describe, expect, it } from "vitest";
import { DOT, draw, plain, type Row, restyled, text } from "./helpers/tool-render.ts";

const row = (toolName: string, r: Row, width?: number) => plain(draw(restyled(toolName, {}), r, width));

describe("websearch", () => {
	it("is the quoted query and how many results came back", () => {
		const out = row("websearch", {
			args: { query: "pi tui", objective: "docs" },
			result: text("1. Pi\n   https://pi.dev\n\nvia exa", { provider: "exa", results: 8 }),
		});
		expect(out).toBe(`${DOT} WebSearch("pi tui")\n  ⎿  8 results`);
	});

	it("says it got an answer when the provider gave one", () => {
		const out = row("websearch", {
			args: { query: "what is pi" },
			result: text("Pi is a coding agent.\n\nvia openai", { provider: "openai", results: 0, answered: true }),
		});
		expect(out).toBe(`${DOT} WebSearch("what is pi")\n  ⎿  Answered, 0 results`);
	});
});

describe("webfetch", () => {
	it("is the page it read and how many it fetched", () => {
		const out = row("webfetch", {
			args: { urls: ["https://pi.dev/docs"] },
			result: text("## Pi — https://pi.dev/docs\n\nbody", { pages: 1, failed: 0 }),
		});
		expect(out).toBe(`${DOT} WebFetch(https://pi.dev/docs)\n  ⎿  Fetched 1 page`);
	});

	it("names the first page and counts the others, and the pages that failed", () => {
		const out = row("webfetch", {
			args: { urls: ["https://a.dev", "https://b.dev", "https://c.dev"] },
			result: text("…", { pages: 3, failed: 1 }),
		});
		expect(out).toBe(`${DOT} WebFetch(https://a.dev +2)\n  ⎿  Fetched 2 of 3 pages`);
	});
});

describe("memory", () => {
	it("is the action and the Memory's name, then what was done", () => {
		const out = row("memory", {
			args: { action: "save", name: "user-role", description: "d", type: "user", body: "b" },
			result: text('Saved Memory "user-role".'),
		});
		expect(out).toBe(`${DOT} Memory(save user-role)\n  ⎿  Saved Memory "user-role".`);
	});

	it("counts the lines of a Memory it read rather than showing them", () => {
		const out = row("memory", { args: { action: "read", name: "x" }, result: text("---\nname: x\n---\nfact") });
		expect(out).toBe(`${DOT} Memory(read x)\n  ⎿  Read 4 lines`);
	});
});

describe("monitor", () => {
	it("is what it watches and the task it started", () => {
		const out = row("monitor", {
			args: { command: "tail -f log", description: "errors in the log" },
			result: text("Monitor started (task b3, expires in 5m unless the source ends first). You will be notified."),
		});
		expect(out).toBe(`${DOT} Monitor(errors in the log)\n  ⎿  Started task b3`);
	});
});

describe("task_stop", () => {
	it("is the task id and the stop message", () => {
		const message = "Successfully stopped task: b3 (npm run dev)";
		const out = row("task_stop", {
			args: { task_id: "b3" },
			result: text(JSON.stringify({ message, task_id: "b3", task_type: "local_bash", command: "npm run dev" })),
		});
		expect(out).toBe(`${DOT} TaskStop(b3)\n  ⎿  ${message}`);
	});
});

describe("schedule_wakeup", () => {
	it.each([
		[{ at: "14:05" }, "at 14:05"],
		[{ delay: 120 }, "in 120s"],
	])("shows the requested time and the scheduled wake-up", (time, label) => {
		const scheduled = "Wake-up w00000001 scheduled for 2026-12-03 14:05.";
		const output = `${scheduled} It starts a turn with its prompt then; cancel it with task_stop.`;
		const call = { args: { prompt: "Check the job", ...time }, result: text(output) };
		const header = `${DOT} ScheduleWakeup(${label})`;
		expect(row("schedule_wakeup", call)).toBe(`${header}\n  ⎿  ${scheduled}`);
		expect(row("schedule_wakeup", { ...call, expanded: true }, 180)).toBe(`${header}\n${output}`);
	});
});

describe("subagent", () => {
	it("is the run's name and how long its report is", () => {
		const out = row("subagent", {
			args: { agent: "explorer", name: "auth-scan", task: "Find every login path" },
			result: text('[Report from subagent "auth-scan" (sub_1), from another session.]\n\nOne\nTwo\nThree', {
				runId: "sub_1",
				name: "auth-scan",
			}),
		});
		expect(out).toBe(`${DOT} Subagent(auth-scan)\n  ⎿  Reported (3 lines)`);
	});

	it("names an inline role when the run has no name, and says a background run runs there", () => {
		const out = row("subagent", {
			args: { agent: { name: "linter", description: "d", instructions: "i" }, task: "t", background: true },
			result: text("Background subagent launched: linter-1 (sub_2)\n…", { deliveryMode: "background" }),
		});
		expect(out).toBe(`${DOT} Subagent(linter)\n  ⎿  Running in the background`);
	});

	it("counts the tasks of a batch, and how long their combined reports are", () => {
		const tasks = [
			{ agent: "explorer", task: "a" },
			{ agent: "reviewer", task: "b" },
		];
		const out = row("subagent", {
			args: { tasks },
			result: text(
				"[Reports from the subagents of batch batch_1, from other sessions, not from the user.]\n\nOne\nTwo",
				{
					batch: "batch_1",
				},
			),
		});
		expect(out).toBe(`${DOT} Subagent(2 tasks)\n  ⎿  Reported (2 lines)`);
	});

	it("counts the steps of a chain", () => {
		const out = row("subagent", {
			args: { chain: [{ agent: "general-purpose", task: "a" }], background: true },
			result: text("Background chain launched: chain_1\n…", { deliveryMode: "background" }),
		});
		expect(out).toBe(`${DOT} Subagent(chain of 1 step)\n  ⎿  Running in the background`);
	});
});

describe("a subagent report", () => {
	it("counts no lines when the run reported nothing", () => {
		const out = row("subagent", {
			args: { agent: "explorer", task: "t" },
			result: text('[Report from subagent "explorer-1" (sub_1), from another session.]\n\n'),
		});
		expect(out).toBe(`${DOT} Subagent(explorer)\n  ⎿  Reported (0 lines)`);
	});
});

describe("the subagent tools", () => {
	it.each([
		["subagent_message", { to: "auth-scan", content: "hi" }, "Message 2 accepted.", "SubagentMessage(auth-scan)"],
		["subagent_stop", { agent: "all" }, "Stopped the turn of 2 subagents.", "SubagentStop(all)"],
		["subagent_close", { agent: "auth-scan" }, 'Closed "auth-scan" (sub_1).', "SubagentClose(auth-scan)"],
		["subagent_roster", {}, "You can message: parent (your orchestrator), lint.", "SubagentRoster()"],
		["subagent_status", {}, "No subagents are running.", "SubagentStatus()"],
	])("%s is its target and its one-line answer", (tool, args, answer, call) => {
		expect(row(tool, { args, result: text(answer) })).toBe(`${DOT} ${call}\n  ⎿  ${answer}`);
	});

	it("subagent_status counts the Runs it lists", () => {
		const run = (name: string) => `${name} (explorer, sub_1): working\n  task: t\n  elapsed: 1m`;
		const out = row("subagent_status", { args: {}, result: text(`${run("a")}\n\n${run("b")}`) });
		expect(out).toBe(`${DOT} SubagentStatus()\n  ⎿  2 runs`);
	});

	it("subagent_models counts the models it lists", () => {
		const models = [
			{ provider: "anthropic", id: "a" },
			{ provider: "anthropic", id: "b" },
		];
		const out = row("subagent_models", { args: { provider: "anthropic" }, result: text(JSON.stringify({ models })) });
		expect(out).toBe(`${DOT} SubagentModels(anthropic)\n  ⎿  2 models`);
	});
});

describe("subagent_resume", () => {
	it.each([" with its earlier context", ""])("shows background status with context suffix %j", (context) => {
		const status = 'Resuming "auth-scan" (sub_1) in the background';
		const output = `${status}${context}, as its generation 2 on faux/faux-main at thinking low.\nIts report will follow.`;
		const call = { args: { agent: "auth-scan", task: "Check another path" }, result: text(output) };
		const header = `${DOT} SubagentResume(auth-scan)`;
		expect(row("subagent_resume", call)).toBe(`${header}\n  ⎿  ${status}`);
		expect(row("subagent_resume", { ...call, expanded: true }, 180)).toBe(`${header}\n${output}`);
	});
});

describe("subagent_integrate", () => {
	it.each([
		{
			preview: true,
			status: 'Preview of integrating "auth-scan" (sub_1) into /work; nothing was applied.',
			detail: "It would apply cleanly.\n\n+new line",
		},
		{
			preview: false,
			status:
				"Integration: applied M auth.ts to /work, onto your checkout as it is now. Nothing was staged, committed or pushed.",
			detail: "Merged with your changes since its baseline: none\nValidation: `npm test` exited with code 0.",
		},
	])("keeps integration detail available on expansion (preview: $preview)", ({ preview, status, detail }) => {
		const call = { args: { agent: "auth-scan", preview }, result: text(`${status}\n${detail}`) };
		const header = `${DOT} SubagentIntegrate(auth-scan)`;
		expect(row("subagent_integrate", call, 180)).toBe(`${header}\n  ⎿  ${status}`);
		expect(row("subagent_integrate", { ...call, expanded: true }, 180)).toBe(`${header}\n${status}\n${detail}`);
	});
});

describe("collaborator_message", () => {
	it("shows the recipient and receipt, with delivery details on expansion", () => {
		const receipt = 'Sent to "review" as a finding (not yet handled).';
		const output = `${receipt} It reaches review at its next safe point while it works, or with its next turn; it never wakes it. Keep working; do not wait for a reply.`;
		const call = { args: { to: "review", kind: "finding", content: "Found a duplicate" }, result: text(output) };
		const header = `${DOT} CollaboratorMessage(review)`;
		expect(row("collaborator_message", call)).toBe(`${header}\n  ⎿  ${receipt}`);
		expect(row("collaborator_message", { ...call, expanded: true }, 240)).toBe(`${header}\n${output}`);
	});
});

describe("a bluclawd tool, expanded or failed", () => {
	const output = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n");

	it("shows every line of its output when expanded", () => {
		const out = row("websearch", { args: { query: "pi" }, result: text(output, { results: 3 }), expanded: true });
		expect(out).toBe(`${DOT} WebSearch("pi")\n${output}`);
	});

	it("never folds an error: the whole output, no summary", () => {
		const out = row("websearch", { args: { query: "pi" }, result: text(output), isError: true });
		expect(out).toBe(`${DOT} WebSearch("pi")\n${output}`);
	});

	it("wraps a long output line rather than cutting it", () => {
		const out = row("websearch", { args: { query: "pi" }, result: text("x".repeat(100)), isError: true }, 40);
		expect(out.match(/x/g)).toHaveLength(100);
	});
});
