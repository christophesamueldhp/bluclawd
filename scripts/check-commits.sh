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

# BLUCLAWD_PUSH_MAX_LOAD, when set, overrides BLUCLAWD_MAX_LOAD here.
BLUCLAWD_MAX_LOAD=${BLUCLAWD_PUSH_MAX_LOAD:-${BLUCLAWD_MAX_LOAD:-12}} "$root/scripts/wait-for-quiet.sh" check

for sha in $todo; do
	add_check_worktree "$sha"
	echo "check: $(git log -1 --format='%h %s' "$sha")"
	# The steps of `npm run check`, spelled out so commits predating that script are checked too.
	# Unset GIT_DIR and friends: git exports them to hooks, and tests that make their own repos would hit this one.
	# shellcheck disable=SC2046
	if ! (cd "$dir" && unset $(git rev-parse --local-env-vars) && npm run lint && npm run deadcode && npm run typecheck && npm test); then
		if [ -f "$dir/.vitest/last-run.json" ] && mkdir -p "$root/.vitest" &&
			mv -f "$dir/.vitest/last-run.json" "$root/.vitest/pre-push-last-run.json"; then
			echo "check: test report kept in .vitest/pre-push-last-run.json" >&2
		fi
		exit 1
	fi
	mkdir -p "$passed"
	touch "$passed/$sha"
	remove_check_worktree
done
