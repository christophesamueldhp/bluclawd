#!/bin/sh
# Waits until this machine's 1-minute load is below BLUCLAWD_MAX_LOAD (default 12). Other projects' work can push
# the load past 100, where the subagent/run tests time out on load alone. BLUCLAWD_MAX_LOAD=off skips the wait.
# The argument names the caller in its messages, for example
#   scripts/wait-for-quiet.sh linux-check
set -eu
max_load=${BLUCLAWD_MAX_LOAD:-12}
who=${1:-wait-for-quiet}
load() {
	if [ -r /proc/loadavg ]; then awk '{ print int($1) }' /proc/loadavg; else sysctl -n vm.loadavg | awk '{ print int($2) }'; fi
}
[ "$max_load" = off ] && exit 0
if [ "$(load)" -ge "$max_load" ]; then
	echo "$who: waiting for the load, now $(load), to drop below $max_load (BLUCLAWD_MAX_LOAD=off skips this)" >&2
	while [ "$(load)" -ge "$max_load" ]; do sleep 30; done
fi
echo "$who: load $(load)" >&2
