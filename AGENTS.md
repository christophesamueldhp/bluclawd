## Agent skills

For local user-facing checks in pi or agent view, use [verify-bluclawd](.claude/skills/verify-bluclawd/SKILL.md).

### Issue tracker

Issues, and the spec for any design settled in conversation, are tracked in GitHub Issues on christophesamueldhp/bluclawd via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

The domain docs are single-context, with one root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.

### Remote web app

To check a change to `daemon/remote/web/` in a browser, run `node scripts/remote-web-dev.ts`. It runs the app against fake panes and prints its URL and pairing code.

### Machine load

Other projects push this machine's load past 100, and the subagent/run tests then time out on load alone. Run `scripts/wait-for-quiet.sh` before a full `npm test`; the pre-push hook, `linux-check.sh` and `stress-test.sh` wait on their own. `BLUCLAWD_MAX_LOAD` sets the threshold (default 12, `off` skips).

To check a fixed commit in a temporary worktree, run `scripts/check-at.sh <commit> [vitest args...]`.

### Real-pi tool errors

A real-pi test fails at once on a tool error that its faux step does not mark `expectError: true`. To list every such error without failing, run the tests with `BLUCLAWD_LIST_TOOL_ERRORS=<file>`.

### Push

Push with `scripts/push.sh <remote> <branch>`. It runs the checks on HEAD before git connects, and the pre-push hook skips a commit that passed them; a plain `git push` leaves the connection idle through the suite until HTTPS drops it. When tests fail, the check reruns only the failures, once, after `scripts/wait-for-quiet.sh`. The commit passes if every failure passes again, and their titles go in its pass record, `<git common dir>/bluclawd-checked/<sha>`. A failure that reproduces fails the check, and so do more than 50 failures (`BLUCLAWD_RERUN_LIMIT`). The reports are kept in `.vitest/pre-push-last-run*.json`.

### Tests a change can break

To run them, run `scripts/test-related.sh [base] [vitest args...]`: `vitest related` on every file changed since `base` (default `main`). A real-pi test that loads an extension only through pi's `-e` path is not found this way.

### Flaky tests

To reproduce a test that fails only under load, run `scripts/stress-test.sh <test file> [-t <name>]`. It runs vitest 16-wide and counts the failed runs, and the failed tests per title.

To rerun the failures in `.vitest/last-run.json` or another Vitest report, run `scripts/rerun-failed.sh [report.json]`.

### Linux

To run the tests on Linux, run `scripts/linux-check.sh [<test file> [-t <name>]]`. It runs vitest in an Ubuntu 24.04 container, on the tree as staged in the git index. It runs the tests only, not lint or typecheck, on 4 vitest workers (`WORKERS=8` for more), and prints the VM's load at the start and end. Run it by hand before a release and when a change touches tmux, the sandbox or pane runs.
