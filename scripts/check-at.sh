#!/usr/bin/env bash
# Runs npm run check in a detached worktree. With Vitest arguments, runs typecheck and the selected tests.
#   scripts/check-at.sh <commit> [vitest args...]
# Waits for quiet and keeps the test report in .vitest/check-at-<short sha>.json.
set -euo pipefail

if [ "$#" -eq 0 ]; then
	echo "Usage: scripts/check-at.sh <commit> [vitest args...]" >&2
	exit 2
fi

# shellcheck source=scripts/check-worktree.sh
. "$(dirname "$0")/check-worktree.sh"
sha=$(git rev-parse --verify --end-of-options "$1^{commit}")
short_sha=$(git rev-parse --short "$sha")
shift
report="$root/.vitest/check-at-$short_sha.json"
"$root/scripts/wait-for-quiet.sh" check-at

save_report() {
	[ -f "$dir/.vitest/last-run.json" ] || return 0
	mkdir -p "$root/.vitest" && mv -f "$dir/.vitest/last-run.json" "$report" && echo "check-at: report $report"
}

cleanup() {
	status=$?
	if [ -n "$dir" ]; then
		save_report || status=1
		remove_check_worktree || status=1
	fi
	exit "$status"
}

interrupt() {
	trap '' HUP INT TERM
	if [ -n "$check_pid" ]; then
		kill -TERM -- "-$check_pid" 2>/dev/null || true
		wait "$check_pid" || true
	fi
	exit "$1"
}

check_pid=
trap cleanup EXIT
trap 'interrupt 129' HUP
trap 'interrupt 130' INT
trap 'interrupt 143' TERM
add_check_worktree "$sha"
echo "check-at: checking $(git log -1 --format='%h %s' "$sha")"

set -m
(
	set +m
	cd "$dir"
	unset GITHUB_ACTIONS
	if [ "$#" -eq 0 ]; then
		npm run check
	else
		npm run typecheck && npx vitest run --reporter=dot --reporter=json --outputFile.json=.vitest/last-run.json "$@"
	fi
) &
check_pid=$!
wait "$check_pid"
