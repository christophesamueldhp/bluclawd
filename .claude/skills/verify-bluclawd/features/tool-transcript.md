# Tool turn and transcript

A prompt can run tools and show a compact transcript. Ctrl+O switches to expanded output and back. A file written in the turn is available to later tools and to the user.

## Sub-features

- `tool-turn` runs a write and read from the same prompt.
- `transcript-expand` shows full read output.
- `transcript-collapse` restores the compact read summary.

## How to get to it (user POV)

- Enter a prompt in pi that leads the model to use a tool.
- Press Ctrl+O in the conversation to expand or collapse tool output.

## Driving it with tmux

Preconditions:

- Launch passed doctor, `"$run/w/proof.txt"` is absent, and `"$run/a/faux/main.json"` contains the launch script.

- **Submit a turn.** Run `"$verify" capture "$run" > "$proof/tool-before.txt"`, `"$verify" text "$run" go`, and `"$verify" key "$run" Enter`. Run `"$verify" wait "$run" 'Verification turn complete.'`. Run `"$verify" capture "$run" > "$proof/tool-compact.txt"`. Look for `Write(proof.txt) (+5)` and `Read 5 lines`.
- **Expand output.** Run `"$verify" key "$run" C-o`, `"$verify" wait "$run" 'Tool output: expanded'`, and `"$verify" capture "$run" > "$proof/tool-expanded.txt"`. The `read proof.txt` block shows `one` through `five`.
- **Collapse output.** Run `"$verify" key "$run" C-o`, `"$verify" wait "$run" 'Tool output: collapsed'`, `"$verify" wait "$run" 'Read 5 lines'`, and `"$verify" capture "$run" > "$proof/tool-collapsed.txt"`. The compact read summary returns.
- **Confirm the write and read.** Run `diff -u <(printf '%s\n' one two three four five) "$run/w/proof.txt"` in Bash. Run `cp "$run/w/proof.txt" "$run/a/faux/main.requests.jsonl" "$proof/"` and `test ! -s "$run/a/faux/unexpected-tool-errors.jsonl"`. The file contains five lines, and the faux requests show the write and read results.

## Gotchas

- Write output can show the same lines as expanded read output. Check the block below `read proof.txt`.
- The faux model can send its final text after a tool error. Check the error log and the file before reporting success. The error log exists only after an unexpected tool error, so `test ! -s` passes when it is missing.
- Each prompt advances the faux script. Use a fresh run to replay the first turn.
