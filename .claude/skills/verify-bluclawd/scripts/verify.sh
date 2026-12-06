#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
cd "$repo"
tmp=$(cd /tmp && pwd -P)

fail() { printf '%s\n' "$*" >&2; exit 1; }
outer() { TMUX_TMPDIR=/tmp tmux -L "$sock" "$@"; }
inner() { tmux -S "$server/tmux.sock" "$@"; }
snapshot() { outer capture-pane -t v -p "$@" | perl -pe 's/\e_pi:\/?fc\a//g'; }
log() { printf '%s\n' "$*" >> "$evidence/actions.log"; }

set_paths() {
  sock=${run##*/}
  agent=$run/a
  server=$run/s
  evidence=${TMPDIR:-/tmp}/bluclawd-verify/$sock
}

wait_screen() {
  local deadline=$((SECONDS + 30)) screen
  while (( SECONDS < deadline )); do
    screen=$(snapshot) || return 1
    if [[ $screen == *"$1"* ]]; then return 0; fi
    sleep 0.1
  done
  printf 'Timed out waiting for %s\n' "$1" >&2
  snapshot -S -200 >&2
  return 1
}

process_has() {
  local command
  command=$(ps eww -o command= -p "$1") || return 1
  [[ " $command " == *" $2 "* ]]
}

daemon_pids() {
  local candidates pid status
  if candidates=$(pgrep -f '[d]aemon/pi-resolve-hook[.]mjs'); then
    for pid in $candidates; do
      if process_has "$pid" "PI_SERVER_DIR=$server"; then printf '%s\n' "$pid"; fi
    done
  else
    status=$?
    [[ $status == 1 ]] || return "$status"
  fi
}

stop_tmux() {
  local message
  if message=$("$1" kill-server 2>&1); then return 0; fi
  case "$message" in
    *'no server running'*|*'No such file or directory'*) ;;
    *) fail "$message" ;;
  esac
}

run_pids() {
  local pid command
  while read -r pid command; do
    if [[ $pid != "$$" && " $command " == *" PI_SERVER_DIR=$server "* ]]; then printf '%s\n' "$pid"; fi
  done < <(ps axeww -o pid=,command=)
}

# A pi that ran a turn leaves a detached after-exit helper, which starts the daemon to save the
# session. Stop every process that carries this run's PI_SERVER_DIR until none is left.
cleanup_run() {
  local pid remaining quiet=0 deadline=$((SECONDS + 30))
  stop_tmux outer
  stop_tmux inner
  while (( quiet < 3 )); do
    remaining=$(run_pids)
    if [[ -z $remaining ]]; then
      quiet=$((quiet + 1))
    else
      quiet=0
      (( SECONDS < deadline )) || fail "Run processes still present: $remaining"
      for pid in $remaining; do
        printf 'Stopping run process PID %s\n' "$pid"
        kill "$pid" 2>/dev/null || :
      done
    fi
    sleep 0.5
  done
  stop_tmux outer
  stop_tmux inner
  rm -rf -- "$run"
  printf 'No process matched PI_SERVER_DIR=%s. Both tmux servers stopped.\nEvidence: %s\n' "$server" "$evidence"
}

pi_env() {
  env -i PATH="$PATH" HOME="$run/h" SHELL=/bin/sh TERM=xterm-256color LC_ALL=en_US.UTF-8 \
    TMPDIR="$run/t" TMUX_TMPDIR=/tmp PI_OFFLINE=1 PI_CODING_AGENT_DIR="$agent" PI_SERVER_DIR="$server" \
    BLUCLAWD_RPC_PROVIDER_EXTENSIONS="$repo/test/fixtures/real-pi/faux.ts" "$@"
}

launch() {
  local pi=${1:-$repo/node_modules/.bin/pi} pin managed_version
  [[ -x $pi ]] || fail "pi executable missing: $pi"
  run=$(mktemp -d "$tmp/bcv.XXXXXXXX")
  set_paths
  trap 'status=$?; if (( status != 0 )); then snapshot -S -200 > "$evidence/launch-failed.txt" || :; cleanup_run >&2; fi' EXIT
  mkdir -p "$evidence" "$agent"/{bluclawd,faux} "$server" "$run"/{h,t,w}
  printf '{}\n' > "$agent/settings.json"
  printf '%s\n' '{"faux":{"type":"api_key","key":"faux"}}' > "$agent/auth.json"
  printf '%s\n' '{"enabled":false}' > "$agent/bluclawd/prompt-assist.json"
  cat > "$agent/faux/main.json" <<'JSON'
[
  {"tool":"write","args":{"path":"proof.txt","content":"one\ntwo\nthree\nfour\nfive\n"}},
  {"tool":"read","args":{"path":"proof.txt"}},
  {"text":"Verification turn complete."}
]
JSON
  pin=$(node -p 'require("./package.json").devDependencies["@earendil-works/pi-coding-agent"]')
  pi_env "$pi" --version > "$run/pi-version"
  managed_version=unavailable
  if [[ -x $HOME/.local/bin/pi ]]; then
    managed_version=$(pi_env "$HOME/.local/bin/pi" --version) || managed_version=unavailable
  fi
  log "Launch $pi with the checkout package and faux/faux-1"
  log "pi $(cat "$run/pi-version"); repo pin $pin; ~/.local/bin/pi $managed_version"
  pi_env tmux -L "$sock" -f /dev/null new-session -d -s v -x 110 -y 90 -c "$run/w" \
    "$pi" -ne -t read,bash,edit,write,grep,find,ls,subagent \
    -e "$repo/test/fixtures/real-pi/faux.ts" -e "$repo" --use-theme bluclawd --provider faux --model faux-1
  wait_screen "bluclawd v$(cat "$run/pi-version")"
  wait_screen '← for agents'
  snapshot -S -200 > "$evidence/launch.txt"
  printf '%s\n' "$run"
}

daemon_read() {
  pi_env node --input-type=module - "$@" <<'JS'
import assert from "node:assert/strict";
import { getSocketPath, newestMtimeMs } from "./daemon/paths.ts";
import { OrchestratorClient } from "./daemon/orchestrator-client.ts";

const client = new OrchestratorClient();
if (process.argv[2] === "rows") {
  console.log(JSON.stringify(await client.list(), null, 2));
} else {
  const info = await client.getDaemonInfo();
  const expected = newestMtimeMs("./daemon") + "|" + process.argv[2];
  assert.equal(info.running, true);
  assert.equal(info.buildId, expected);
  console.log(JSON.stringify({ socket: getSocketPath(), ...info, expected }));
}
JS
}

doctor() {
  local version session pid cwd
  version=$(cat "$run/pi-version")
  outer has-session -t '=v'
  wait_screen "bluclawd v$version"
  read -r session pid cwd < <(inner list-panes -s -F '#{session_name} #{pane_pid} #{pane_current_path}')
  kill -0 "$pid"
  [[ $(inner show-environment -t "$session" PI_CODING_AGENT_DIR) == "PI_CODING_AGENT_DIR=$agent" ]] ||
    fail 'Unexpected pi agent dir.'
  [[ $(inner show-environment -t "$session" PI_SERVER_DIR) == "PI_SERVER_DIR=$server" ]] ||
    fail 'Unexpected pi server dir.'
  [[ $cwd == "$run/w" ]] || fail "Unexpected pi working dir: $cwd"
  printf 'tmux %s, pi PID %s, bluclawd v%s\nPI_CODING_AGENT_DIR=%s\nPI_SERVER_DIR=%s\nwork=%s\n' \
    "$sock" "$pid" "$version" "$agent" "$server" "$cwd"
  if [[ -S $server/server.sock ]]; then
    daemon_read "$version"
  else
    local pids
    pids=$(daemon_pids)
    [[ -z $pids ]] || fail "Run daemon exists before its socket is ready."
    printf 'Daemon has not started.\n'
  fi
}

command=${1:-}
shift || :
if [[ $command == launch ]]; then
  launch "$@"
  exit
fi

run=${1:-}
[[ $run == "$tmp/"* && $run =~ /bcv\.[[:alnum:]]{8}$ && $run == "$tmp/${run##*/}" &&
   -d $run && -O $run && ! -L $run ]] || fail 'Pass the state directory printed by launch.'
shift
set_paths
case "$command" in
  doctor) doctor ;;
  capture) snapshot -S -200 ;;
  wait) wait_screen "$1" ;;
  text) log "Type: $1"; outer send-keys -t v -l -- "$1" ;;
  key) log "Keys: $*"; outer send-keys -t v "$@" ;;
  rows) [[ -S $server/server.sock ]] || fail 'Open agent view to start the private daemon.'; daemon_read rows ;;
  cleanup) cleanup_run ;;
  *) fail "Unknown verification command: $command" ;;
esac
