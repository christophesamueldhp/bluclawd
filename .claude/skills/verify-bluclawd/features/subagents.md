# Subagent runs

The model can delegate a task to a subagent with the `subagent` tool. The run works in its own pi pane while the conversation shows it in a panel. When it finishes, its report returns to the conversation, and `/tasks` lists it.

## Sub-features

- `subagent-launch` starts a named run from a model tool call.
- `subagent-panel` shows the running run's name, agent, model, and state under the prompt.
- `subagent-pane` runs the subagent as an interactive pi in its own pane.
- `subagent-report` returns the report to the conversation, with the full report under Ctrl+O.
- `subagent-tasks` lists finished runs in `/tasks`.

## How to get to it (user POV)

- Enter a prompt that leads the model to call the `subagent` tool.
- Watch the panel under the prompt while the run works.
- Press Ctrl+O to expand the report in the transcript.
- Enter `/tasks` to see the runs, and press Esc to close it.

## Driving it with tmux

Preconditions:

- Launch passed doctor. Launch allows the `subagent` tool and passes the faux model to runs through `BLUCLAWD_RPC_PROVIDER_EXTENSIONS`.
- The faux script for the orchestrator is `"$run/a/faux/main.json"`. A run's script is named after the run, so the run `look` reads `"$run/a/faux/look.json"`.

- **Seed the scripts.** The run waits for a gate file before its final text, so the running state can be captured.
  ```bash
  printf 'the codeword is PELICAN\n' > "$run/w/notes.txt"
  printf '%s\n' '[{"tool":"subagent","args":{"agent":"explorer","name":"look","task":"Read notes.txt and say the codeword."}},{"text":"The look is done."}]' > "$run/a/faux/main.json"
  printf '[{"tool":"read","args":{"path":"notes.txt"}},{"text":"The codeword is PELICAN.","until":"%s"}]\n' "$run/w/look.go" > "$run/a/faux/look.json"
  ```
- **Start the run.** Run `"$verify" text "$run" go` and `"$verify" key "$run" Enter`. Run `"$verify" wait "$run" 'Subagent(look)'` and `"$verify" wait "$run" '1 subagent'`. Poll until `"$run/a/faux/look.requests.jsonl"` has two lines, so the run has read the file and is waiting at the gate. Run `"$verify" capture "$run" > "$proof/subagent-running.txt"`. The panel shows `look  explorer  faux/faux-1  running`.
- **See the run's pane.** List the inner panes with `tmux -S "$run/s/tmux.sock" list-sessions -F '#{session_name}'`. Besides the orchestrator's `pi-*` pane there is a `sub_*` pane. Capture it with `tmux -S "$run/s/tmux.sock" capture-pane -t "$pane" -p -S -60 > "$proof/subagent-pane.txt"`. It shows the task, `Read(notes.txt)`, and the footer `← subagent of pi-…`.
- **Finish the run.** Run `touch "$run/w/look.go"` and `"$verify" wait "$run" 'The look is done.'`. Run `"$verify" capture "$run" > "$proof/subagent-done.txt"`. The transcript shows `Reported (8 lines)` under `Subagent(look)`, and the `sub_*` pane is gone from the list.
- **Expand the report.** Run `"$verify" key "$run" C-o`, `"$verify" wait "$run" 'Tool output: expanded'`, and `"$verify" capture "$run" > "$proof/subagent-expanded.txt"`. The report shows `The codeword is PELICAN.` and `Outcome: completed`. Run `"$verify" key "$run" C-o` and `"$verify" wait "$run" 'Tool output: collapsed'`.
- **List the runs.** Run `"$verify" text "$run" /tasks`, `"$verify" key "$run" Enter`, and `"$verify" wait "$run" 'Enter to view'`. Run `"$verify" capture "$run" > "$proof/subagent-tasks.txt"`. `Done (1)` lists `explorer: Read notes.txt and say the codeword.` as `closed`. Run `"$verify" key "$run" Escape`.
- **Confirm the report reached the model.** Run `cp "$run"/a/faux/*.requests.jsonl "$proof/"` and `test ! -s "$run/a/faux/unexpected-tool-errors.jsonl"`. The second request in `main.requests.jsonl` ends with a `subagent` tool result that contains `The codeword is PELICAN.` and `Outcome: completed`.

## Gotchas

- Without `subagent` in launch's `-t` list, the call fails with `Tool subagent not found` and the faux model still sends its final text. Check the error log.
- Without `BLUCLAWD_RPC_PROVIDER_EXTENSIONS`, the run's pi has no faux model and the run fails.
- Runs are separate pi processes in the inner tmux server. Cleanup stops them with the rest of the run's processes.
- Each prompt advances both scripts. Use a fresh run to replay.
