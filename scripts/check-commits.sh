#!/bin/sh
# Runs the steps of `npm run check` on a clean checkout of each given commit, so uncommitted work can't make
# the result green or red, and records each pass in <git common dir>/bluclawd-checked/<sha>. A commit with a
# recorded pass is skipped: a push retried after a network error does not run the suite again.
#   scripts/check-commits.sh HEAD
set -eu

# shellcheck source=scripts/check-worktree.sh
. "$(dirname "$0")/check-worktree.sh"
trap remove_check_worktree EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

passed="$(git rev-parse --path-format=absolute --git-common-dir)/bluclawd-checked"
todo=
for rev in "$@"; do
	sha=$(git rev-parse --verify "$rev^{commit}")
	if [ -f "$passed/$sha" ]; then
		echo "check: $(git log -1 --format='%h %s' "$sha") passed before, skipped"
	else
		todo="$todo $sha"
	fi
done
[ -n "$todo" ] || exit 0

# Tests that time out under another project's load pass when run again at low load. A failed suite is rerun once,
# failures only, after waiting for quiet, with this checkout's rerun-failed.sh so an older commit is checked the
# same way. The commit passes only if every failure passes again; their titles go in its pass record. More than
# RERUN_LIMIT failures, or any failure that reproduces, fails the check and keeps both reports.
RERUN_LIMIT=${BLUCLAWD_RERUN_LIMIT:-50}
rerun_failures() {
	report="$dir/.vitest/last-run.json"
	if [ -f "$report" ]; then
		mkdir -p "$root/.vitest"
		cp -f "$report" "$root/.vitest/pre-push-last-run.json"
		echo "check: test report kept in .vitest/pre-push-last-run.json" >&2
	else
		return 1
	fi
	failed=$(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const files = (r.testResults ?? []).filter((f) => f.status === "failed" && !(f.assertionResults ?? []).some((a) => a.status === "failed")); console.log((r.numFailedTests ?? 0) + files.length)' "$report") || return 1
	if [ "$failed" -gt "$RERUN_LIMIT" ]; then
		echo "check: $failed failures, more than $RERUN_LIMIT; not rerun" >&2
		return 1
	fi
	echo "check: $failed failures; rerunning them once at low load" >&2
	# shellcheck disable=SC2046
	if (cd "$dir" && unset $(git rev-parse --local-env-vars) && BLUCLAWD_MAX_LOAD=${BLUCLAWD_PUSH_MAX_LOAD:-${BLUCLAWD_MAX_LOAD:-12}} "$root/scripts/rerun-failed.sh" "$report") >"$passed/$sha.rerun" 2>&1; then
		cat "$passed/$sha.rerun"
		echo "check: every failure passed on rerun; recorded in $passed/$sha" >&2
		return 0
	fi
	cat "$passed/$sha.rerun"
	[ -f "$dir/.vitest/last-run.rerun.json" ] && cp -f "$dir/.vitest/last-run.rerun.json" "$root/.vitest/pre-push-last-run.rerun.json"
	echo "check: a failure reproduced; rerun report kept in .vitest/pre-push-last-run.rerun.json" >&2
	return 1
}

# BLUCLAWD_PUSH_MAX_LOAD, when set, overrides BLUCLAWD_MAX_LOAD here.
BLUCLAWD_MAX_LOAD=${BLUCLAWD_PUSH_MAX_LOAD:-${BLUCLAWD_MAX_LOAD:-12}} "$root/scripts/wait-for-quiet.sh" check

for sha in $todo; do
	add_check_worktree "$sha"
	echo "check: $(git log -1 --format='%h %s' "$sha")"
	# The steps of `npm run check`, spelled out so commits predating that script are checked too.
	# Unset GIT_DIR and friends: git exports them to hooks, and tests that make their own repos would hit this one.
	# shellcheck disable=SC2046
	if ! (cd "$dir" && unset $(git rev-parse --local-env-vars) && npm run lint && npm run deadcode && npm run typecheck); then
		exit 1
	fi
	mkdir -p "$passed"
	: >"$passed/$sha.rerun"
	# shellcheck disable=SC2046
	if ! (cd "$dir" && unset $(git rev-parse --local-env-vars) && npm test); then
		if ! rerun_failures; then
			rm -f "$passed/$sha.rerun"
			exit 1
		fi
	fi
	if [ -s "$passed/$sha.rerun" ]; then mv -f "$passed/$sha.rerun" "$passed/$sha"; else rm -f "$passed/$sha.rerun" && touch "$passed/$sha"; fi
	remove_check_worktree
done
