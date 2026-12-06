---
name: verify-bluclawd
description: "Verify Bluclawd changes in the real pi TUI in tmux and its agent-view daemon. Use for local user journeys, bug reproduction, and evidence."
---

# Verify Bluclawd

Bluclawd is a package of pi extensions. pi is the terminal coding agent. The TUI opens agent view, which lists sessions from a local daemon over a Unix socket. The daemon can also serve the remote web app.

## Launch

From the repo root, use the existing checkout dependencies, Node with native TypeScript support, and tmux 3.3 or newer. Run the load check before a long pass. A blank load means the check could not read it.

```bash
scripts/wait-for-quiet.sh
verify=.claude/skills/verify-bluclawd/scripts/verify.sh
run=$("$verify" launch)
proof=${TMPDIR:-/tmp}/bluclawd-verify/${run##*/}
printf 'State %s\nEvidence %s\n' "$run" "$proof"
```

Launch starts the full checkout package with `-e "$repo"` and loads the [faux model](../../../test/fixtures/real-pi/faux.ts) as an extra extension. It allows the tools `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, and `subagent`, and passes the faux model to subagent runs through `BLUCLAWD_RPC_PROVIDER_EXTENSIONS`. It seeds an empty settings file, a fake credential for `faux/faux-1`, and a script at `"$run/a/faux/main.json"`. It disables the separate prompt assistance model. Launch returns when `bluclawd v<pi-version>` and `← for agents` appear. A failed launch takes a capture if possible and cleans up.

The outer tmux server has a unique `-L "${run##*/}"` name and a session named `v`. Bluclawd opens its own tmux server at `"$run/s/tmux.sock"` inside that terminal. Each run has a fresh home, work dir `"$run/w"`, `PI_CODING_AGENT_DIR="$run/a"`, and `PI_SERVER_DIR="$run/s"`. The launcher clears inherited credentials and sets `PI_OFFLINE=1`. Keep saved sessions in this private agent dir so daemon rows and session files can be checked.

Launch uses `node_modules/.bin/pi` by default and records its version, the repo pin, and the version of `~/.local/bin/pi` if present. To check the locally managed pi, use `run=$("$verify" launch "$HOME/.local/bin/pi")` and set `proof` as above. Use a fresh run for the next recipe.

## Doctor

```bash
"$verify" doctor "$run" > "$proof/doctor.txt" && cat "$proof/doctor.txt"
```

Require a live pi pane, the expected Bluclawd header, and the private dirs in the tmux session environment. A fresh launch normally has no daemon. After opening agent view, run doctor again. It must report the socket under `"$run/s"` and the checkout's daemon build ID for the running pi version. Doctor only reads state.

## Drive

Read the [feature map](features/README.md) and follow the recipe for the changed behavior. The helpers record each input and use real tmux actions. For example, these type `/help`, submit it, wait for the visible heading, and capture the result.

```bash
"$verify" text "$run" /help
"$verify" key "$run" Enter
"$verify" wait "$run" '— help'
"$verify" capture "$run" > "$proof/help.txt"
```

With raw tmux, the equivalent input and capture commands are:

```bash
TMUX_TMPDIR=/tmp tmux -L "${run##*/}" send-keys -t v -l -- /help
TMUX_TMPDIR=/tmp tmux -L "${run##*/}" send-keys -t v Enter
TMUX_TMPDIR=/tmp tmux -L "${run##*/}" capture-pane -t v -p -S -200 |
  perl -pe 's/\e_pi:\/?fc\a//g'
```

The filter removes pi's fake cursor markers. `wait` tests visible text in the current viewport. `capture` includes 200 lines of scrollback. Use `C-o` through the key helper to toggle tool output.

For scripted integration tests, reuse [`startRealPi`](../../../test/helpers/real-pi.ts) and the [real-pi fixtures](../../../test/fixtures/real-pi/). The faux script supports tool calls, text replies, and a file gate via `until`. To query daemon rows after opening agent view:

```bash
"$verify" rows "$run" > "$proof/rows.json"
```

If code needs rows before the UI opens agent view, set `PI_SERVER_DIR` and `PI_CODING_AGENT_DIR` to the run's dirs, create the checkout's `OrchestratorClient`, and call `ensureDaemon()` before `list()`. A direct query before startup gets `ENOENT` on `server.sock`.

For remote web UI changes, run `node scripts/remote-web-dev.ts` from the repo root. It prints a loopback URL and a disposable pairing code, uses fake panes, and reserves an available port. Open the printed URL, pair, and stop the script with Ctrl+C when done. For a change involving real panes or daemon behavior, drive pi and check the private daemon as well.

## Evidence

Save the screen before and after each action in `"$proof"`. The helper keeps `actions.log` and the startup screen there. Copy side effects there too, such as the file written by pi, the faux request log, or daemon rows. Keep the faux fixture at the model boundary. Drive the TUI for user actions and use files and daemon reads to confirm their effects.

## Cleanup

Run this even after a failed recipe. If you use a shell script to drive the app, set an EXIT trap after launch.

```bash
"$verify" cleanup "$run" | tee "$proof/cleanup.txt"
test ! -d "$run" && test -s "$proof/launch.txt"
```

Cleanup stops this run's two tmux servers. It then stops every process whose environment has this run's exact `PI_SERVER_DIR` and repeats until three checks in a row find none, before removing scratch state. A pi that ran a turn leaves a detached helper that starts the daemon after pi exits, to save the session, so the daemon can appear after the tmux servers stop. Evidence stays in `"$proof"`. Keep the user's pi state and processes outside the run.

To check for leftovers yourself, look for a running tmux server and for processes with the run's environment. Success means both tmux commands report no server and the loop prints no PIDs.

```bash
TMUX_TMPDIR=/tmp tmux -L "${run##*/}" list-sessions
tmux -S "$run/s/tmux.sock" list-sessions
ps axeww -o pid=,command= | while read -r pid command_line; do
  if [[ " $command_line " == *" PI_SERVER_DIR=$run/s "* ]]; then printf '%s\n' "$pid"; fi
done
```

If the sandbox hides process environments or blocks tmux sockets, use authorized local execution for the isolated run. Keep the same run ID and evidence path through teardown.
