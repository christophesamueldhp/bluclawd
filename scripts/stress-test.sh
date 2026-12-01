#!/usr/bin/env bash
# Reproduces a test that fails only under parallel load. It runs `vitest run` WIDTH-wide (default 16),
# ROUNDS times (default 3), and counts the failed runs and, per title, the failed tests. Arguments go to vitest, for example
#   scripts/stress-test.sh test/sandbox-reaper.test.ts -t "left behind"
# LOAD=test/subagents-writer-backend.test.ts runs a second stress of that file alongside and
# reports its count too. It starts once scripts/wait-for-quiet.sh finds the load low (BLUCLAWD_MAX_LOAD=off skips that).
shopt -s nullglob
width=${WIDTH:-16}
rounds=${ROUNDS:-3}
logs=$(mktemp -d)
"$(dirname "$0")/wait-for-quiet.sh" stress-test || exit
if [ -n "${LOAD:-}" ]; then
	LOAD= BLUCLAWD_MAX_LOAD=off "$0" "$LOAD" >"$logs/load.out" 2>&1 &
	load=$!
fi
for round in $(seq "$rounds"); do
	slots=()
	for slot in $(seq "$width"); do
		npx vitest run --outputFile.json="$logs/$round-$slot.json" "$@" >"$logs/$round-$slot.log" 2>&1 || touch "$logs/$round-$slot.failed" &
		slots+=($!)
	done
	wait "${slots[@]}"
done
failed=("$logs"/*.failed)
load_failed=0
if [ -n "${load:-}" ]; then
	wait "$load" || load_failed=1
	echo "load ($LOAD): $(tail -1 "$logs/load.out")"
fi
# One count per title: a run that failed may have failed one test of many.
failed_tests=$(node -e '
	const { readFileSync, readdirSync } = require("node:fs");
	const { join, relative } = require("node:path");
	const titles = new Map();
	for (const file of readdirSync(process.argv[1]).filter((name) => name.endsWith(".json"))) {
		let report;
		try {
			report = JSON.parse(readFileSync(join(process.argv[1], file), "utf8"));
		} catch {
			continue;
		}
		for (const suite of report.testResults ?? []) {
			const path = relative(process.cwd(), suite.name);
			const failed = (suite.assertionResults ?? []).filter((test) => test.status === "failed");
			const names = failed.length > 0 || suite.status !== "failed" ? failed.map((test) => test.fullName) : ["(the file itself)"];
			for (const name of names) titles.set(`${path} > ${name}`, (titles.get(`${path} > ${name}`) ?? 0) + 1);
		}
	}
	for (const [title, count] of [...titles].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
		console.log(`${String(count).padStart(7)} ${title}`);
' "$logs")
[ -n "$failed_tests" ] && echo "$failed_tests"
for marker in "${failed[@]}"; do
	grep -m1 -E "Error" "${marker%.failed}.log"
done | sort | uniq -c
tests_failed=$(printf '%s\n' "$failed_tests" | awk '{ sum += $1 } END { print sum + 0 }')
echo "${#failed[@]}/$((width * rounds)) runs failed, $tests_failed failed tests in all; logs in $logs"
[ ${#failed[@]} -eq 0 ] && [ $load_failed -eq 0 ]
