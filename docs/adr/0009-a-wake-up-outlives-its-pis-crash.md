# A wake-up outlives its pi's crash

An orchestrator's agent can schedule a wake-up. A wake-up is a turn of its own that starts once, at a set time, with a prompt it wrote. It is a record, not a process. The session log owns it, and the pi hands its pending ones to the daemon, starting the daemon if it must. While the pi is alive it fires its own. When the pi is gone without ending its session, as in a crash, the daemon reopens the session in agent view's tmux to take the wake-up that falls due, late if the daemon was down or the Mac asleep. Ending the session cancels its wake-ups, as it closes its runs (ADR-0008): a quit, `/new`, a `/resume` of another session, a fork, navigation with `/tree`, and deleting its row. Restoring the conversation with `/rewind` keeps pending wake-ups.

Decided 2026-11-10; the spec is GitHub issue #268, settled by comparing bluclawd with the durable sleeps of `pi/packages/durable`.

## Considered options

- **Durable only within the session, fired when it is next opened**: rejected. The use cases, such as polling CI, a deploy or a monitor, need the turn at its time, and a crash is not the user's choice to stop.
- **Reopening the session even after a quit**: rejected. A quit is the user ending the session, as it is for runs; reopening it behind their back would make a quit mean nothing.
- **A durable mode of `bash` or `monitor`**: rejected. Background shells are never revived after their pi is gone, because a dead process must not be resurrected. A wake-up has no process to revive.

## Consequences

- Agent view, its exit hand-off, and wake-up hand-off share the daemon restart rule. A client restarts the daemon if the newest file modification time under its `daemon/` directory is later. If the times match, a higher pi version triggers a restart. The daemon refuses restart requests from older builds and clients that omit the build stamp. Switching to an older Git branch can update file times, so the checkout can count as a newer build.
- A Silent pane keeps its row across daemon restarts while tmux still has the pane. The daemon leaves its wake-ups for that pi to fire when it beats again. The daemon also leaves wake-ups to a held-up pi outside tmux.
- The daemon counts a session's pi as gone when its process no longer runs (decided in #280), not by its heartbeat. A pi outside tmux never registers one. The pi hands over its pid with its start time, which `ps` gives both sides, so a later process with the same pid, as after a restart of the Mac, is not taken for it. A Silent pane's pi, or a held-up pi outside tmux, still runs, so the daemon leaves its wake-ups to it.
- A failed or timed-out process check leaves the wake-ups with their pi and uses none of the reopen attempts. The daemon refuses a start while the wake-ups' holder is alive, even after its heartbeat lapses. When the daemon reopens a session, it records the pane and refuses another start while tmux still has that pane, even before its first heartbeat or after a daemon restart.
- After three failed reopens, the daemon records the session file and the reason in `wakeups.log` and stops reopening it. The daemon keeps the held wake-ups across restarts. They fire when the session next opens.
- A Delete cancels wake-ups the session log cannot record, so a later `/resume` of the session file must not revive them. The daemon leaves word of each one it cancelled in the server dir (decided in #281), whether its pi crashed earlier or agent view's Delete killed it just now. Neither the daemon nor a pi reopening the session takes those wake-ups; the pi records them cancelled in the log.
- A session's pi that ran outside tmux comes back in agent view's tmux when the daemon reopens it.
- No wake-up is dropped for being late; it fires once, saying when it was due.
- A signal counts as a crash (decided 2026-11-10, in #280). pi takes a SIGHUP or SIGTERM for a quit, but a pi ended by one that bluclawd did not send, such as a closed terminal, a `kill`, a logout or restart, keeps its wake-ups. A pane bluclawd hangs up itself, on a stop in agent view or a run closed, leaves word first, and ends as a quit. Agent view's Delete kills a live pi outright, so it records nothing, and the Delete's own word cancels its wake-ups; a deleted row's pane the daemon still finds when it beats again is hung up as a quit.
