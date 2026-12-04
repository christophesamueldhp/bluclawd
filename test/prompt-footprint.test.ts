import { afterEach, describe, expect, it } from "vitest";
import { ALL_TOOLS, capturePrefixes, capturePrompt } from "../scripts/prompt-footprint.ts";

const PROFILES = { "the default profile": {}, "all tools declared": ALL_TOOLS };
const CEILINGS = { "the default profile": 10_930, "all tools declared": 15_659 };

const RUN_CEILINGS = { explorer: 2_789, "general-purpose": 3_862, reviewer: 2_989 };

const platform = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
});

function asDarwin(): void {
	Object.defineProperty(process, "platform", { value: "darwin" });
}

describe("Prompt footprint", () => {
	it.each(Object.entries(CEILINGS))(
		"the orchestrator's in %s stays at or under its ceiling",
		async (name, ceiling) => {
			asDarwin();
			const { footprint } = await capturePrompt(PROFILES[name as keyof typeof PROFILES]);
			expect(footprint).toBeLessThanOrEqual(ceiling);
		},
	);

	it("a session with no setting does not declare monitor, nor name it in a snippet or guideline", async () => {
		const { tools, system } = await capturePrompt();
		expect(tools.map((tool) => tool.name)).not.toContain("monitor");
		expect(`${system.sections?.tools}\n${system.sections?.rules}`).not.toMatch(/\bmonitor\b/);
	});

	it.each([
		["the defaultTools setting", { defaultTools: ["+monitor"] }],
		["--tools", { tools: ["+monitor"] }],
	])("a session given monitor by %s declares it, with its snippet", async (_route, profile) => {
		const { tools, system } = await capturePrompt(profile);
		expect(tools.map((tool) => tool.name)).toContain("monitor");
		expect(system.sections?.tools).toMatch(/^- monitor: /m);
	});

	it("a session with no setting declares neither schedule_wakeup nor memory, nor names them, nor has <memory>", async () => {
		const { tools, system } = await capturePrompt();
		expect(tools.map((tool) => tool.name)).not.toContain("schedule_wakeup");
		expect(tools.map((tool) => tool.name)).not.toContain("memory");
		expect(system.sections?.memory).toBeUndefined();
		expect(JSON.stringify({ system, tools })).not.toMatch(/schedule_wakeup|\bmemory\b/i);
	});

	it.each([
		["the defaultTools setting", { defaultTools: ["+schedule_wakeup", "+memory"] }],
		["--tools", { tools: ["+schedule_wakeup", "+memory"] }],
	])("a session given schedule_wakeup and memory by %s declares both, with <memory>", async (_route, profile) => {
		const { tools, system } = await capturePrompt(profile);
		expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["schedule_wakeup", "memory"]));
		expect(system.sections?.memory).toContain("Memory index");
	});

	it("keeps the delegation guidance that the ceiling must not squeeze out", async () => {
		const { tools } = await capturePrompt();
		const description = tools.find((tool) => tool.name === "subagent")?.description ?? "";
		expect(description).toContain("Do small work yourself");
		expect(description).toContain("give them together as `tasks`");
		expect(description).toContain("give them as `chain`");
		expect(description).toContain("No sequence of roles is required");
		expect(description).toContain("no need to fill every slot");
		expect(description).toContain("A run that only reads shares your checkout and needs no worktree");
		expect(description).toContain("`subagent_integrate`");
		expect(description).not.toContain("A Report ends with what the runtime saw");
		expect(description).toContain("Do not paste the conversation or large file contents");
		expect(description).not.toContain("last write wins");
		expect(description).not.toContain("Tightly coupled sequential steps");
	});

	it("tells the orchestrator what Integration reports about the check", async () => {
		const { tools } = await capturePrompt();
		expect(tools.find((tool) => tool.name === "subagent_integrate")?.description).toContain(
			"reports the check's source, exit code and output",
		);
	});

	it.each(Object.entries(RUN_CEILINGS))("a run of %s stays at or under its ceiling", async (role, ceiling) => {
		asDarwin();
		const { footprint } = await capturePrompt({ role });
		expect(footprint).toBeLessThanOrEqual(ceiling);
	});

	it.each(Object.entries(PROFILES))(
		"keeps the system message and the tools byte-identical across consecutive requests in %s",
		async (_name, profile) => {
			const [first, ...rest] = await capturePrefixes(profile);
			expect(rest).toHaveLength(2);
			for (const prefix of rest) expect(prefix).toBe(first);
		},
	);
});
