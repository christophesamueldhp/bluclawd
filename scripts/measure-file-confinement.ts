import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { parseSandbox } from "../ext/sandbox/config.ts";
import { createConfinement } from "../ext/sandbox/confinement.ts";
import { runSandboxCommand, startSandbox, stopSandbox } from "../ext/sandbox/runtime.ts";

const run = promisify(execFile);
const root = realpathSync(mkdtempSync(join(tmpdir(), "bluclawd-confinement-cost-")));
const cwd = mkdtempSync(join(root, "project-"));
const originalCwd = process.cwd();
const context = { cwd } as ExtensionToolContext;

const rounds = 5;
const trials = 20;
const warmups = 3;

function percentile95(values: number[]): number {
	return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

function timing(values: number[]): number[] {
	return values.map((value) => Number(value.toFixed(2)));
}

async function measure(
	operation: string,
	baseline: () => Promise<void>,
	confined: () => Promise<void>,
	verify: () => void,
) {
	async function sample(call: () => Promise<void>) {
		const started = performance.now();
		await call();
		const elapsed = performance.now() - started;
		verify();
		return elapsed;
	}

	for (let i = 0; i < warmups; i++) {
		await sample(baseline);
		await sample(confined);
	}
	const before: number[] = [];
	const after: number[] = [];
	const addedByRound: number[] = [];
	for (let round = 0; round < rounds; round++) {
		const local: number[] = [];
		const sandboxed: number[] = [];
		for (let i = 0; i < trials; i++) {
			if (i % 2 === 0) {
				local.push(await sample(baseline));
				sandboxed.push(await sample(confined));
			} else {
				sandboxed.push(await sample(confined));
				local.push(await sample(baseline));
			}
		}
		before.push(...local);
		after.push(...sandboxed);
		addedByRound.push(percentile95(sandboxed) - percentile95(local));
	}
	const p95 = [percentile95(before), percentile95(after)];
	console.log(
		JSON.stringify({
			operation,
			samplesPerMode: before.length,
			p95Ms: timing(p95),
			addedP95Ms: timing([p95[1] - p95[0]])[0],
			addedP95MsByRound: timing(addedByRound),
		}),
	);
}

try {
	process.chdir(cwd);
	const setting = parseSandbox({ enabled: true });
	if (setting.kind !== "on") throw new Error("Expected an enabled sandbox");
	const confinement = createConfinement({
		settings: setting.settings,
		denyRules: [],
		workspace: { cwd, tmp: mkdtempSync(join(root, "temp-")) },
	});
	assert.deepEqual(await startSandbox(confinement.config, async () => false), { kind: "ready" });
	console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version }));

	let content = "";
	const writePath = "write.txt";
	const stockWrite = createWriteToolDefinition(cwd);
	function write(tool: typeof stockWrite) {
		return async () => {
			content = content.startsWith("a") ? "b".repeat(1024) : "a".repeat(1024);
			const result = await tool.execute("measure", { path: writePath, content }, undefined, undefined, context);
			assert.deepEqual(result.content, [{ type: "text", text: `Successfully wrote to ${writePath}` }]);
		};
	}
	await measure("write", write(stockWrite), write(confinement.fileTools.write), () => {
		assert.equal(readFileSync(writePath, "utf8"), content);
	});

	const editPath = "edit.txt";
	const rest = "x".repeat(1024);
	let line = "before";
	writeFileSync(editPath, `${line}\n${rest}\n`);
	const stockEdit = createEditToolDefinition(cwd);
	function edit(tool: typeof stockEdit) {
		return async () => {
			const oldText = line;
			line = line === "before" ? "after" : "before";
			const result = await tool.execute(
				"measure",
				{ path: editPath, edits: [{ oldText, newText: line }] },
				undefined,
				undefined,
				context,
			);
			assert.equal(result.details?.firstChangedLine, 1);
		};
	}
	await measure("edit", edit(stockEdit), edit(confinement.fileTools.edit), () => {
		assert.equal(readFileSync(editPath, "utf8"), `${line}\n${rest}\n`);
	});

	mkdirSync("search");
	for (let i = 0; i < 30; i++) {
		writeFileSync(join("search", `${i}.txt`), `needle\n${rest}\n`);
	}
	const rgArgs = ["--no-config", "--json", "--line-number", "--color=never", "--hidden", "needle", "search"];
	let output = "";
	await measure(
		"grep (rg)",
		async () => {
			output = (await run("rg", rgArgs, { cwd })).stdout;
		},
		async () => {
			const result = await runSandboxCommand(["rg", ...rgArgs], cwd);
			assert.equal(result.exitCode, 0, result.stderr);
			output = result.stdout.toString("utf8");
		},
		() => assert.equal(output.match(/"type":"match"/g)?.length, 30),
	);
} finally {
	await stopSandbox();
	process.chdir(originalCwd);
	rmSync(root, { recursive: true, force: true });
}
