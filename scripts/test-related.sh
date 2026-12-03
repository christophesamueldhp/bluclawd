#!/usr/bin/env bash
# Runs the tests a change can break: `vitest related` on every file changed since BASE (default main),
# committed or not, untracked included. Further arguments go to vitest, for example
#   scripts/test-related.sh spec-4 --maxWorkers 4
# Vitest follows imports, so a real-pi test that loads an extension only through pi's `-e` path is missed.
# It starts once scripts/wait-for-quiet.sh finds the load low (BLUCLAWD_MAX_LOAD=off skips that).
set -euo pipefail
base=${1:-main}
shift || true
cd "$(git rev-parse --show-toplevel)"
files=()
while IFS= read -r file; do
	[[ $file == *.ts || $file == *.js || $file == *.mjs ]] && files+=("$file")
done < <({ git diff --name-only --diff-filter=d "$(git merge-base "$base" HEAD)"; git ls-files --others --exclude-standard; } | sort -u)
if [ ${#files[@]} -eq 0 ]; then
	echo "test-related: no changed source files since $base"
	exit 0
fi
"$(dirname "$0")/wait-for-quiet.sh" test-related
exec npx vitest related --run "${files[@]}" "$@"
