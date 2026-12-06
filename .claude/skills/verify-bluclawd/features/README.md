# Bluclawd verification map

Read the index, then follow the feature file for the behavior you changed.

## Baseline preconditions

- Work from the checkout root with its dependencies available.
- Set `verify=.claude/skills/verify-bluclawd/scripts/verify.sh`, `run=$("$verify" launch)`, and `proof=${TMPDIR:-/tmp}/bluclawd-verify/${run##*/}` as described in [Verify Bluclawd](../SKILL.md).
- Require `"$verify" doctor "$run"` to pass. Start with a fresh prompt and private scratch dirs.

## Driving conventions

- Start each recipe with a fresh launch unless its preconditions say otherwise.
- Keep quoted commands, key names, and expected labels as written.
- Use `text` for literal text, `key` for keys, and `wait` for visible labels.
- Clean up each run, including failures. Keep the proof.

## Proof and skip reporting

- Save the action log and before-and-after captures. Name each artifact with the feature ID or entry point.
- For a mutation, capture an independent read of the result, such as the file or daemon row.
- Report paths as verified, failed with the observed error, or unreachable with the attempted command and missing prerequisite.
- If the seed lacks a required precondition, record the failed journey and its cause in `Gotchas`. Verify each entry point on its own.

## Feature entry contract

Start each feature with an H1 and one paragraph of user-visible behavior. Follow with these four H2s in order.

1. `Sub-features` lists short IDs, one per line.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:`. Labeled bullets pair user actions with exact commands and observable results.
4. `Gotchas` records traps and unmet prerequisites.

Keep the map to user actions, required state, commands, and observable proof.

## Features

- [Welcome and help](welcome-help.md) covers startup and `/help`.
- [Tool turn and transcript](tool-transcript.md) covers a prompt, real file tools, and both transcript views.
- [Agent view](agent-view.md) covers keyboard and slash command entry, session rows, and leaving the view.
- [Subagent runs](subagents.md) covers a delegated run, its panel and pane, its report, and `/tasks`.
