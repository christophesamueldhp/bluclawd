#!/bin/sh
# Checks HEAD, then pushes; arguments go to git push, for example
#   scripts/push.sh origin main
# git opens the connection before the pre-push hook runs, and a 5-minute suite inside the hook left it idle
# until HTTPS broke (curl 6). Checked first, HEAD's pass is recorded and the hook skips it.
set -eu
"$(dirname "$0")/check-commits.sh" HEAD
exec git push "$@"
