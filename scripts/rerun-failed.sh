#!/usr/bin/env bash
# Reruns failed Vitest tests after waiting for quiet, with WORKERS workers (default 2).
#   scripts/rerun-failed.sh [report.json]
# Defaults to .vitest/last-run.json and saves <report>.rerun.json alongside it.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
if [ "$#" -gt 1 ]; then
	echo "Usage: scripts/rerun-failed.sh [report.json]" >&2
	exit 2
fi
report=${1:-"$root/.vitest/last-run.json"}
case $report in
	/*) ;;
	*) report="$PWD/$report" ;;
esac
cd "$root"

exec node --input-type=module - "$report" "${WORKERS:-2}" <<'JS'
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const [input, workerCount] = process.argv.slice(2);
const root = process.cwd();
const output = `${input.replace(/\.json$/, "")}.rerun.json`;
const workers = Number(workerCount);
if (!Number.isSafeInteger(workers) || workers < 1) throw new Error("WORKERS must be a positive integer");

function testPath(filename) {
	const path = relative(root, filename);
	if (!path.startsWith("../")) return path;
	return filename.match(/(?:^|\/)(test\/.+)$/)?.[1] ?? path;
}

const failures = new Map();
const report = JSON.parse(readFileSync(input, "utf8"));
if (!Array.isArray(report.testResults)) throw new Error(`Invalid Vitest report: ${input}`);
for (const suite of report.testResults) {
	const file = testPath(suite.name);
	const tests = (suite.assertionResults ?? []).filter((test) => test.status === "failed");
	const cases = tests.map((test) => ({ title: test.fullName, error: test.failureMessages?.[0] }));
	if (suite.status === "failed" && cases.length === 0) cases.push({ title: null, error: suite.message });
	if (cases.length === 0) continue;
	failures.set(file, [...(failures.get(file) ?? []), ...cases]);
	for (const { title, error } of cases) {
		console.log(`${file} > ${title ?? "(the file itself)"}: ${error?.split(/\r?\n/, 1)[0] || "No error message"}`);
	}
}

if (failures.size === 0) {
	console.log("No failures to rerun.");
	process.exit(0);
}

const quiet = spawnSync("scripts/wait-for-quiet.sh", ["rerun-failed"], { stdio: "inherit" });
if (quiet.error) throw quiet.error;
if (quiet.status !== 0) process.exit(quiet.status ?? 1);

const { createVitest, escapeTestName } = await import("vitest/node");
const staging = mkdtempSync(join(dirname(output), ".rerun-"));
const pendingReport = join(staging, "report.json");
try {
	const vitest = await createVitest("test", {
		run: true,
		maxWorkers: workers,
		reporters: ["dot", "json"],
		outputFile: { json: pendingReport },
	});
	let unhandledErrors;
	try {
		await vitest.standalone();
		const specs = [];
		for (const [file, cases] of failures) {
			const names = cases.map(({ title }) => title);
			const testNamePattern = names.includes(null) ? undefined : new RegExp(`^(?:${names.map((name) => escapeTestName(name)).join("|")})$`);
			for (const spec of vitest.getModuleSpecifications(resolve(file))) {
				specs.push(spec.project.createSpecification(spec.moduleId, { testNamePattern }, spec.pool));
			}
		}
		({ unhandledErrors } = await vitest.runTestSpecifications(specs));
	} finally {
		await vitest.close();
	}

	const rerun = JSON.parse(readFileSync(pendingReport, "utf8"));
	renameSync(pendingReport, output);
	const suites = new Map(rerun.testResults.map((suite) => [testPath(suite.name), suite]));
	const reproduced = [];
	const passed = [];
	const unverified = [];
	for (const [file, cases] of failures) {
		const suite = suites.get(file);
		for (const { title } of cases) {
			const matching = suite?.assertionResults.filter((test) => test.fullName === title) ?? [];
			const statuses = title === null ? [suite?.status] : matching.map((test) => test.status);
			const label = `${file} > ${title ?? "(the file itself)"}`;
			if (statuses.includes("failed")) reproduced.push(label);
			else if (statuses.includes("passed")) passed.push(label);
			else unverified.push(label);
		}
	}

	function printList(label, tests) {
		console.log(`${label} (${tests.length})`);
		for (const test of tests) console.log(`  ${test}`);
	}
	printList("Reproduced", reproduced);
	printList("Passed on rerun (likely load)", passed);
	if (unverified.length) printList("No result on rerun", unverified);
	console.log(`Rerun report: ${output}`);
	if (!rerun.success || reproduced.length || unverified.length || unhandledErrors.length) process.exitCode = 1;
} finally {
	rmSync(staging, { recursive: true, force: true });
}
JS
