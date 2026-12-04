# A run outlives its orchestrator's crash

**Revised 2026-12-04:** Since ADR-0013, a session reopened in agent view can also take over its open pane runs after a crash.

Supersedes the part of ADR-0006 that says a run lives as long as its orchestrator's session. A crash does not end the session. When the orchestrator's pi disappears without ending its session, a working run finishes its turn, stores its Report, and is then closed; an idle one is closed at once. When the session starts again, it takes over the runs still open on its branch, as a reload always did. pi does not resume a tool call a crash cut off, so a run taken over, and a Report pulled for one, comes as a notice, and the run goes on in the background. Ending the session still closes its runs: a quit, `/new`, `/resume` of another session, a fork, tree navigation.

Deleting a session's row stops its run tree before ending its pi. The daemon gives pane, RPC, and nested runs five seconds to stop, then kills any remaining run hosts.

Runs on pi's RPC (ADR-0010) keep this contract without a pane. A run's host, not its pane, outlives the orchestrator and the daemon, and the reopened session takes the run over from its run directory, as ADR-0010 records (#308). What follows of panes holds for runs in tmux from before, which are still taken over this way until they end.

Decided 2026-11-09; the spec is GitHub issue #267, settled by comparing bluclawd's subagents with `pi/packages/durable`.

## Considered options

- **A grace period after the orchestrator's pane is gone**: rejected. The run knows when its turn ends, so there is no timer to tune.
- **Keeping a run that waits on a dialog open**: rejected. Nobody is left to answer it, and with no timer it would never end, so it is closed like an idle one.

## Consequences

- A run can change orchestrator panes. The session that takes it over tells it its own pane, and from then on its Reports, heartbeats and ← go there. A run accepts this only from its own orchestrator's session.
- A session open in two pis at once lets the later one take over the earlier one's open runs. Before, it closed them.
- An orchestrator reopened outside tmux has no pane to take its runs over to, so it closes them, as before.
