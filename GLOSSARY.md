# bluclawd

An extension pack for the pi coding agent: a sandboxed shell, background sessions, and an orchestrator that delegates work to subagents.

## Language

### Subagents

**Run**:
One delegated piece of work owned by its orchestrator, the session or run that launched it, with its own identity, session, context, transcript and reports. A run can span multiple generations; its saved context can outlive the process doing its work.
_Avoid_: job, task (for a subagent's work), teammate

**Nested run**:
A run whose orchestrator is another run. The nesting limit counts levels below the user's session. Its tools and sandbox policy come from its immediate orchestrator, and Integration applies its changes to that orchestrator's workspace.
_Avoid_: sub-subagent, grandchild, child agent

**Orchestrator run**:
A run that launched runs of its own. When its pi is idle and those runs are still working, it is Waiting. If its generation ends while they are working, Bluclawd stops them.
_Avoid_: parent run, parent agent

**Forked run**:
A run launched without a role. It starts with its orchestrator's conversation, system prompt, model, and thinking level, and can narrow its tools at launch. A full fork on Anthropic with matching pi versions can reuse the orchestrator's prompt cache. A stripped fork carries recent user messages and final replies. A forked run cannot fork.
_Avoid_: fork (pi's `/fork` of a session), clone, context copy

**Run workspace**:
The files and directories a run works with, which may be shared for reading or isolated for changes. An isolated run workspace has a defined starting state and does not automatically receive later edits from other runs or its orchestrator.
_Avoid_: sandbox (for the workspace itself)

**Integration**:
Applying a run's isolated changes to the orchestrator's workspace, preserving intervening changes and verifying the combined result. The call's `check` takes priority over `subagents.integrationCheck` in trusted project settings, which takes priority over the global setting. A failed check leaves the changes applied. Integration does not by itself include committing or publishing those changes.
_Avoid_: automatic merge (when no Git merge is involved)

**Cancellation**:
Ending the selected work and its executing subprocesses, and cancelling pending steps when a batch or chain is cancelled, while retaining sessions and partial changes. User-cancelled work requires an explicit instruction to resume; a late message cannot restart it.
_Avoid_: rollback, deletion, stopping the wait

**Batch**:
Independent runs launched together by one orchestrator call, admitted all together or not at all. One member's failure leaves the others working. The batch settles once every member has, with one bounded account of every member's outcome and a reference to each full report; cancelling it cancels every member, working or queued.
_Avoid_: chain (for runs that depend on each other), group

**Declared paths**:
The repository-relative files or directories a writer claims in a Batch. When a Batch has two or more writers, Admission requires disjoint declarations from every writer. Integration lists changes outside the declared paths and applies them under the usual rules.

**Chain**:
Dependent runs launched by one orchestrator call as ordered steps. Each starts only once the step before it completed, and it is given that step's report, never its transcript. When a step edits, every step works in one isolated workspace, one at a time; a later step continues an earlier one's context only by explicit resume. A failed, cancelled or blocked step halts the chain, and the steps after it never run; a review that reports defects has completed. Once the chain completes, Integration can apply its output. At the user's request, `halted: true` applies a halted chain as it stands.
_Avoid_: pipeline, batch (for independent runs)

**Report**:
A run's account of its work, given to its orchestrator when that work settles. Further work in the same run can produce another report, including after resume.
_Avoid_: result (as if it came once), final answer

**Evidence**:
What the runtime saw of a Generation, apart from its Report's claim: its outcome, the checks it ran, where it worked and what it changed. It comes from what the Generation left on disk: its transcript, its stored outcome and its worktree as Git sees it. It never comes from the run's own text.
_Avoid_: account (the Report's word), proof

**Settled**:
A Generation's work is settled when its pi is idle with nothing queued, its inbox is sealed and no run it launched is still working; a Batch or Chain is settled when every member is.
_Avoid_: idle (for a pi whose inbox is still open)

**Stop**:
Requesting cancellation of a run's active work while retaining its session and partial changes. Stopping work is distinct from leaving it running in the background.
_Avoid_: stopping the wait, cleanup

**Workspace cleanup**:
Removing a run workspace without deleting its transcript or reports. A workspace containing changes requires an explicit user cleanup request; cleanup may make resume unavailable if the required workspace state cannot be restored.
_Avoid_: stop, cancellation, deleting the session

**Generation**:
One launch or one Resume of a run. It records the pi installation of the user's session at the root of the tree so recovery can start the same pi.
_Avoid_: generation for the orchestrator's session being reloaded or replaced

**Token budget**:
An optional soft limit on one Generation's reported tokens, including cache reads and writes. The smaller of the role's and the call's limits applies. At the limit, the run finishes its current turn and gets one final turn to write its Report without tools. A Resume starts with a fresh budget.

**Pane run**:
A run whose generation runs as an interactive pi in a pane of agent view's private tmux server, which the user can open and type in. The kind is chosen at launch, Resume, and recovery of a queued generation that never started. One run can be a pane run and later an RPC run. A run is named after the kind of its latest generation.
_Avoid_: run in a pane, run in tmux (for a legacy run)

**RPC run**:
A run whose generation runs on pi's RPC without a pane. It is the fallback when the user's session is in print, JSON, or RPC mode, when it is outside agent view's tmux, and when pane runs are disabled in global settings. Its model sees exactly what a pane run's would.
_Avoid_: run on pi's RPC, RPC run for every run since ADR-0010

**Legacy run**:
A run started before ADR-0010, as an interactive pi in tmux. It is followed until it ends and never resumed, so it never becomes another kind.
_Avoid_: run in tmux from before, pane run

**Attribution**:
Where a run's usage is counted. It is counted in the run's own sessions, like any session's usage, never in the orchestrator's. An orchestrator shows the total of every run below it, nested runs included, apart from its own usage. Each token is counted once, however often a run reports, resumes or starts a new session.
_Avoid_: reconciling, double counting

**Admission**:
The checks that accept or reject a launch or a resume before a run starts: deny rules, the role's tools, the nesting depth, the orchestrator's sandbox state, the model and thinking level, the run's name, and whether the orchestrator's session and branch are still current.
_Avoid_: validation, preflight

**Parent scope**:
The orchestrator's session, and its session epoch, that a run or message belongs to. The session epoch changes whenever that session is switched, forked, replaced or shut down, which makes everything of the earlier epoch stale. A reload keeps the session, and its open runs; so does reopening it after a crash, which takes over its runs still open. A run whose originating entry is no longer on the active branch is out of scope too.
_Avoid_: generation, runtime generation

**Collaboration**:
Independent orchestrator sessions the user linked, with `/collaborate` in one of them, for work the user named. Its members may send each other findings, questions and blockers; no one else is reached, and nothing a member sends adds a member, changes the work or starts a turn in another member. Changing the work makes what was sent under the earlier one stale. A session is in one at most. Switching to another session, forking or quitting leaves it, and with one member left it ends; a reload keeps it. If pi crashes, the daemon keeps the session's membership in memory. A daemon restart ends the Collaboration.
_Avoid_: group chat, broadcast, peer discovery

**Resume**:
Continuing a saved run with an explicit instruction from the orchestrator or the user, using the root session's current pi for the next generation. It keeps any saved conversation. If recovery failed before the earlier generation reached pi, the instruction begins the conversation. Starting another run with the same role creates a separate run.
_Avoid_: restart, rerun

**Waiting**:
The orchestrator between turns while runs it launched are still working. An orchestrator run lets go of its queue slot while Waiting and claims a slot before it receives a Report that wakes it. Idle runs and runs waiting for input in their own sessions do not count as working.
_Avoid_: idle, stopped, done (while runs are working)

### Confinement

**Sandbox**:
The boundary around the model's commands and file tools. The sandbox is opt-in. At Admission and each Resume, a run captures its orchestrator's live sandbox state, profile, default-secret setting, and effective releases for that generation. With the sandbox on, its profile limits filesystem access. With the sandbox off, the OS imposes no run-specific confinement.
_Avoid_: permissions, deny rules (they match text and hold with the sandbox off)

**Deny rule**:
A rule that blocks a tool call whose text matches it, whether the sandbox is on or off.
_Avoid_: permission, policy (for the sandbox's)

**Sandbox profile**:
The model's filesystem access while the sandbox is on. Read-only confines writes to session temp. Workspace lets the model write the project, temp, and configured extra directories. Custom lets the model read the project and system directories, read and write session temp and its listed write directories, and read its listed read-only directories.
_Avoid_: mode, permission mode

**Protected path**:
A project configuration path, such as `.pi/` or `.git/hooks`, that the filesystem sandbox protects from writes by default.
_Avoid_: secret (the files the model may not read)

**Default secret**:
A path in the sandbox's optional credential file list, such as `.env` or `~/.ssh`. The list restricts reads. File tools also refuse writes to these paths.
_Avoid_: protected path (the paths the model may not write)

**Release**:
The user's exception for one protected path, default secret, or credential variable. A release applies to a session or project folder. A run takes its orchestrator's releases at Admission.
_Avoid_: allow rule, permission, grant

### Tasks

**Task**:
An entry in `/tasks` and `task_stop`: a background shell, a monitor, a wake-up, or a run as seen from there. Only the user's session starts background shells, monitors and wake-ups; a run starts none.
_Avoid_: task for the run itself inside `subagents`

**Wake-up**:
A turn a session's agent schedules for itself. It starts once, at a set time or as soon after it as the session can take it, with a prompt the agent wrote. It outlives its pi crashing, or being ended by a signal bluclawd did not send, such as a closed terminal or a kill, and the session is opened again to take it. Ending the session, forking, navigating with `/tree`, or deleting its row cancels it. Restoring the conversation with `/rewind` keeps it. The user's session schedules wake-ups, a run does not. A session may hold several at once.
_Avoid_: timer, reminder, cron job, sleep, scheduled task

### Agent view

**Roster**:
The rows agent view lists now. They are the daemon's list as last read, with what this view just did, such as a delete or a Manual order, shown ahead of the daemon confirming it.
_Avoid_: list (the daemon's, before this view's changes), cache

**Manual order**:
The place the user gives a row in its band in agent view, in the Pinned band or a directory's band. Needs input, Working and Idle always list by recency. Pinning or unpinning a row clears it, and a filter hides rows without moving them.
_Avoid_: sort order, position

### Web

**Search provider**:
The service a web search is sent to: Exa or OpenAI. It is chosen independently of the model the session chats with.
_Avoid_: web provider, search model, provider (alone)

### Remote control

**Chat**:
One session, identified by its session file, opened in the remote app on a phone. It stays with that session while the session's row moves between a pane and storage, and ends when another session or the list is shown.
_Avoid_: open session, conversation

**Phone control**:
The rules that decide, for one session, whether a Chat's action is allowed and what it becomes: a message for its pane, a change the daemon makes itself (rename a stored session, pin, delete), a read of its transcript or a task's output, its status, the commands it lists, or a refusal with an error code.
_Avoid_: admission (a run's launch checks), validation

**Chat verdict**:
Whether a Chat may take each kind of action on a listed row, and why not, as the daemon lists it with each row. The kinds are a message, the settings (model, thinking level, trust), a rename, a pin, a delete, and stopping its tasks; a read is none. While no terminal on the Mac shows pi, every kind is refused. Otherwise only a live pane's row takes a message, a setting or a task's stop; a Silent pane's, a starting one's or a stored one's does not. A rename is refused only on a Silent pane's row. A delete is refused on a live or Silent pane's row, because its pi has to quit first, and on a starting one, because its pane would list it again. A pin is never refused. Phone control, the HTTP gate and the phone's list all read it, so the phone never offers what the daemon would refuse.
_Avoid_: running, alive (a row's pane, not what it takes)

**Unseen**:
A session whose pi finished a turn since its Chat was last opened on this phone. Each phone keeps its own, and opening the Chat clears it; it is not a state, so a Done, Failed or Stopped row may be Unseen or not.
_Avoid_: unread, new

**Daemon lifetime**:
The marker of one daemon process, given to the phone with each prompt it accepts. After a restart, the daemon records taken and queued prompts reported by a pane for its row. If the phone asks about a prompt from an earlier lifetime that the daemon still has no record of, it answers lost once the row's pane reports outcomes.
_Avoid_: build id, version, generation

**Prompt outcome**:
What became of a prompt or slash command a phone sent, reported back by the id the phone gave it. Taken means pi started a turn with it, or the pane pressed Enter for the command. Queued means pi queued it behind the turn in progress. The pane can refuse a prompt or command when pi is compacting or the session changed. It can refuse a command if pi is busy, the composer holds a draft, a dialog has the keyboard, or tmux cannot press Enter in the pane (unreachable). It refuses a prompt if the selected skills no longer load (invalid skills).

A prompt is lost if its pane goes away while it is still in the inbox or queued in pi, or if pi drops it from its queue. Stopping a turn, using the dequeue key, or ending a session can drop queued prompts. Pi going quiet without the prompt ever appearing in its queue also counts as a drop. A Silent pane loses what is still in its inbox at once, while what pi holds waits on its report. After a daemon restart, the phone gets taken or queued again if the pane reports that outcome. The daemon answers lost for an earlier lifetime only when the pane reports outcomes and the daemon still has no record of the prompt. The phone puts refused and lost prompts back in its composer. A pane from an older build reports no outcomes, and the phone estimates what happened for that pane.
_Avoid_: PhoneOutcome (phone control's decision), delivered (the pane's heartbeat took it, nothing more)

**Delete**:
Removing a session's row from agent view and the phone's list. The daemon stops its run tree before ending its pi. After five seconds it kills any run hosts that still run. For a row without a session ID, the daemon can stop runs attached to its known pane. It reports a refusal if it has neither the session ID nor the pane. The session file stays on the Mac. The daemon keeps a delete mark across restarts and ignores late saves while the mark is active. If the deleted pane still runs and sends a heartbeat, the daemon ends it. A `/resume` from another window lists the session as a new row.
_Avoid_: close, stop, forget

**Silent pane**:
A pane that missed its heartbeat while tmux still has its session. Its pi may be held up, as when the Mac slept. The daemon keeps the row across restarts while the pane exists. Opening the row switches to that pane. The pane goes on as that row when it beats again. The Silent mark ends once tmux no longer has the pane, the pane unregisters, or it beats on another session.
_Avoid_: dead pane, stale pane

**Session changed**:
Why a phone's prompt is refused when it was sent to another session than its pane's. Either the pane is on another one now and refuses it, or its session ended before pi took it, for a new one, a `/resume` of another file or a fork, and the daemon refuses it. A reload or a `/resume` of the same file is still the session it was sent to; a fork has a row of its own.

### Models

**Active model**:
The model selected to answer in a session. Selecting it is separate from choosing which models belong to Scoped models.
_Avoid_: scoped model (when referring to the selected model)

**Scoped models**:
The chosen set of models offered for scoped selection and quick cycling, identified by provider and model independently of the active account. Membership does not make a model the Active model.
_Avoid_: active models

**Session model scope**:
The Scoped models belonging to one session, retained when it is reopened and inherited as an independent copy by a fork. Changing it does not change the Default model scope or another open session's choices.

**Default model scope**:
The globally saved baseline of Scoped models for new sessions, unless a project-specific choice takes precedence. Saving it also applies the selection to the current session, without changing other open sessions.

### Memory

**Memory**:
One fact the agent keeps for one Project across sessions: who the user is, guidance they gave, the state of ongoing work, or where to look something up. The user's session keeps it; a run does not.
_Avoid_: note, entry, context file (`AGENTS.md`, `CLAUDE.md`)

**Memory index**:
One line per Memory of the Project, given to the agent when its session starts, while the `memory` tool is active and `/memory` is on. A Memory saved during the session is not added to it until the session starts again or reloads.
_Avoid_: MEMORY.md (its file, not the concept)

**Project**:
Whose Memory a session sees. It is the git repository the session's directory belongs to, shared by all its worktrees, or the directory itself outside git.
_Avoid_: workspace, repo (alone), cwd

### Prompt

**Prompt footprint**:
The text bluclawd adds to what a session's model reads with a request: its sections of the system prompt, its tool definitions with their parameter descriptions, and the reminders it attaches to a request. pi's own prompt and the conversation are not part of it; an orchestrator's and a run's are counted apart.
_Avoid_: system prompt (for all of it), prompt size, context
