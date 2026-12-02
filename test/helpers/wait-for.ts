import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { expect, vi } from "vitest";
import { type UnexpectedToolError, unexpectedToolErrorsPath } from "../fixtures/real-pi/faux.ts";
import { readinessMs } from "./heartbeats.ts";
import { runStages } from "./run-files.ts";

const reportedToolErrors = new Map<string, number>();
let realPiAgentDir: string | undefined;

/** Makes every wait fail at once on a tool error this real pi did not expect, and say where its runs stand. */
export function watchRealPi(agentDir: string | undefined): void {
	realPiAgentDir = agentDir;
}

/**
 * The tool errors a real pi's faux scripts did not expect, and no test has been told of yet.
 * With BLUCLAWD_LIST_TOOL_ERRORS set to a file, they are appended there, and the test goes on.
 */
export function unreportedToolErrors(agentDir = realPiAgentDir): Error | undefined {
	if (!agentDir || !existsSync(unexpectedToolErrorsPath(agentDir))) return undefined;
	const failures = readFileSync(unexpectedToolErrorsPath(agentDir), "utf8")
		.split("\n")
		.slice(0, -1)
		.map((line) => JSON.parse(line) as UnexpectedToolError);
	const reported = reportedToolErrors.get(agentDir) ?? 0;
	if (failures.length <= reported) return undefined;
	reportedToolErrors.set(agentDir, failures.length);
	const lines = failures
		.slice(reported)
		.map(
			({ session, step, tool, text }) =>
				`${session}'s ${tool} failed, which its script did not expect (step ${step}): ${text}`,
		);
	const listTo = process.env.BLUCLAWD_LIST_TOOL_ERRORS;
	if (!listTo) return new Error(lines.join("\n"));
	const { testPath = "", currentTestName } = expect.getState();
	const test = `${relative(process.cwd(), testPath)} > ${currentTestName}`;
	appendFileSync(listTo, lines.map((line) => `${test}: ${line}\n`).join(""));
	return undefined;
}

type Waited<T> = { toolFailed: Error } | { result: T };

export function waitFor<T>(check: () => T, { timeout = readinessMs } = {}): Promise<Exclude<T, false>> {
	const stillFalseWithCallerStack = new Error(`condition still false after ${timeout}ms`);
	// biome-ignore lint/plugin: the one place that sizes vi.waitFor's deadline.
	return vi
		.waitFor(
			(): Waited<Exclude<T, false>> | Promise<Waited<Exclude<T, false>>> => {
				let checked: { result: T } | { error: unknown };
				try {
					checked = { result: check() };
				} catch (error) {
					checked = { error };
				}
				const toolFailed = unreportedToolErrors();
				// A tool error ends the wait at once, which a throw here would not: vi.waitFor retries it.
				if (toolFailed) return { toolFailed };
				if ("error" in checked) throw checked.error;
				const { result } = checked;
				if (result instanceof Promise) return result.then((value) => ({ result: value }));
				if (result === false) throw stillFalseWithCallerStack;
				return { result: result as Exclude<T, false> };
			},
			{ timeout },
		)
		.then(
			(waited) => {
				if ("toolFailed" in waited) throw waited.toolFailed;
				return waited.result;
			},
			(error: unknown) => {
				const stage = realPiAgentDir ? runStages(realPiAgentDir) : "";
				if (stage && error instanceof Error) error.message += `\n${stage}`;
				throw error;
			},
		);
}

export async function waitWhileProgressing<T>(check: () => T, progress: () => number): Promise<T> {
	for (;;) {
		const seen = progress();
		const outcome = await waitFor(() => {
			try {
				return { met: check() };
			} catch (error) {
				if (progress() > seen) return undefined;
				throw error;
			}
		});
		if (outcome) return outcome.met;
	}
}
