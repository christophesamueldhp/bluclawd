# Agent view

Agent view lists sessions and their activity. Open it from the pi prompt, find the named conversation in `Idle`, then return to the conversation or quit.

## Sub-features

- `agents-open` opens agent view from an empty prompt or `/agent-view`.
- `agents-arm` asks for a second Left press after an edit in the last two seconds.
- `agents-row` shows the named conversation in `Idle`.
- `agents-return` returns to the prompt with Esc.
- `agents-quit` quits the terminal with Ctrl+C twice.

## How to get to it (user POV)

- Press Left on an empty pi prompt. Within two seconds of editing or using prompt history (Up, Down), the first Left only shows a hint, and a second Left opens the view.
- Enter `/agent-view` at the pi prompt.
- In agent view, press Esc to return to the conversation or Ctrl+C twice to quit.

## Driving it with tmux

Preconditions:

- Launch passed doctor, the fresh prompt is empty, and the daemon has yet to start.

- **Open with Left.** Run `"$verify" capture "$run" > "$proof/agent-before.txt"`, `"$verify" key "$run" Left`, and `"$verify" wait "$run" 'esc returns to it'`. Run `"$verify" capture "$run" > "$proof/agent-left.txt"`. Wait for the daemon's socket, then require doctor to report its build ID.
  ```bash
  (
    deadline=$((SECONDS + 15))
    until [[ -S "$run/s/server.sock" ]]; do
      (( SECONDS < deadline )) || exit 1
      sleep 0.1
    done
    "$verify" doctor "$run" > "$proof/doctor-open.txt"
  )
  ```
- **Return and seed a named conversation.** Run `"$verify" key "$run" Escape` and `"$verify" wait "$run" '← for agents'`. Run `printf '%s\n' '[{"text":"Agent view ready."}]' > "$run/a/faux/main.json"`. Run `"$verify" text "$run" go` and `"$verify" key "$run" Enter`. Wait with `"$verify" wait "$run" 'Agent view ready.'`. Run `"$verify" text "$run" '/name Verify agent'`, `"$verify" key "$run" Enter`, and `"$verify" wait "$run" 'Verify agent'`.
- **Open after editing.** Run these commands together so the second Left arrives before the hint expires. The first Left shows the hint and the second opens the view.
  ```bash
  "$verify" key "$run" x BSpace Left
  "$verify" wait "$run" 'Press ← again to open agents'
  "$verify" capture "$run" > "$proof/agent-armed.txt"
  "$verify" key "$run" Left
  "$verify" wait "$run" 'esc returns to it'
  "$verify" wait "$run" 'Verify agent'
  "$verify" capture "$run" > "$proof/agent-left-left.txt"
  ```
- **Check the idle row.** The TUI shows `Verify agent` under `Idle`. Poll the daemon until the same row is online and idle, and keep the last response.
  ```bash
  (
    deadline=$((SECONDS + 15))
    until "$verify" rows "$run" > "$proof/rows.json" &&
      node -e 'const rows = require(process.argv[1]); process.exitCode = Number(!rows.some(r => r.label === "Verify agent" && r.status === "online" && r.activity === "idle"));' "$proof/rows.json"; do
      (( SECONDS < deadline )) || exit 1
      sleep 0.1
    done
  )
  ```
- **Open with the slash command.** Run `"$verify" key "$run" Escape`, `"$verify" wait "$run" '← for agents'`, and `"$verify" capture "$run" > "$proof/agent-return.txt"`. Run `"$verify" text "$run" /agent-view` and `"$verify" key "$run" Enter`. Run `"$verify" wait "$run" 'esc returns to it'` and `"$verify" capture "$run" > "$proof/agent-slash.txt"`. Check for the same idle row.
- **Quit.** Run `"$verify" key "$run" C-c C-c`. Poll `TMUX_TMPDIR=/tmp tmux -L "${run##*/}" has-session -t '=v'` until it reports that the session or server is gone. Save that result as `"$proof/agent-quit.txt"`, then run cleanup.

## Gotchas

- Left edits the prompt when text is present. Backspace leaves it empty while still exercising the recent-edit path.
- The hint lasts three seconds, and the second Left must arrive before it clears to use the armed path. Run the commands in one shell block. After the hint clears, the edit is more than two seconds old, so a single Left opens the view directly.
- The view can display the current conversation before its daemon row arrives. Wait for the row by name before logging proof.
- Use the private saved session from launch and name it after its first prompt.
