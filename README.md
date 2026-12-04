# bluclawd

A feature layer for [pi](https://github.com/earendil-works/pi), installed as an
ordinary pi package, not a fork. **Nothing here modifies a file pi owns**, and
nothing here bundles pi's own source. Install pi normally, then install this on
top.

## Install

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent   # pi itself
brew install tmux                                                  # agent view needs it
npm install --omit=dev --omit=peer --prefix /path/to/this/repo     # the sandbox runtime
pi install /path/to/this/repo                                     # this layer
pi                                                                 # run it
```

Git 2.40 or newer is needed (`subagent_integrate` merges with `git merge-tree --merge-base`); tested with 2.43 and 2.54.

For a Git installation, use `pi install git:github.com/christophesamueldhp/bluclawd`;
pi installs the package's production dependencies automatically. To update this package, use
`pi update git:github.com/christophesamueldhp/bluclawd`. Choose host upgrades separately;
`pi update --all` also updates pi itself. Restart pi or run `/reload` to load updated extensions.
Prompt assistance is included and enabled by default; no separate extension installation is needed.

Identity is plain pi: `~/.pi/agent` and the `pi` binary. The name "bluclawd"
appears in the welcome header, theme names, and its own state paths.

## How it works

bluclawd uses two mechanisms, both pi's own:

| Need | pi's mechanism |
|---|---|
| What ships | `package.json`'s `pi.extensions`, an explicit, ordered list of files; pi runs each event's handlers in that order. `tmux-launch` is first. Outside agent view's private tmux, its `session_start` moves the interactive session into an agent-view pane and exits, so the others' startup does not run a second time in a process about to end. That order saves startup cost and does not affect correctness. `permissions` is next, ahead of `sandbox` and `checkpoints`, the other `tool_call` handlers in `pi.extensions`. Pi stops at the first handler that blocks, so a deny rule blocks wherever it sits, but first it is the reason the model is told, and `checkpoints` does no Git scan for a call that never runs. `tmux-launch` handles no tool calls, so being ahead of `permissions` costs nothing |
| What a feature does | `ExtensionAPI`: `registerCommand`, `registerTool`, `registerShortcut`, `appendEntry` + `registerEntryRenderer`, `ui.custom`, `setHeader`, `resources_discover`, … |

`bin.mjs` is a convenience entry point for trying this out without a separate
`pi install`. It imports `@earendil-works/pi-coding-agent` as a normal
dependency, and it is not how `pi install` loads this package.

## What ships

```
package.json    the pi package manifest (pi.extensions, pi.themes, peer dependencies)
bin.mjs         convenience entry point for local runs
themes/         the bluclawd themes: bluclawd's six palettes
daemon/         agent view's session registry (state in ~/.pi/server, or $PI_SERVER_DIR), and its client, tmux and row code the extensions share
ext/            the feature layer, one directory per extension
  _shared/      cross-extension state (via globalThis), settings readers, vendored pi internals
scripts/        probe-extensions.ts: headless report of what each extension registers
test/           vitest suites, self-contained: no monorepo, no fixture files
```

bluclawd has 18 extensions. Pi's own packages are peers; the vendored sandbox runtime is a production dependency.

| Extension | Registers |
|---|---|
| `tmux-launch` | outside agent view's private tmux, interactive `pi` starts its session as an agent-view pane and attaches to it, even from inside your own tmux |
| `permissions` | deny-rule gate on every tool call; Alt+M |
| `sandbox` | `/sandbox` confines the model's `bash`, `monitor`, `write` and `edit` writes |
| `checkpoints` | `/rewind` |
| `background-bash` | `/tasks`; the `bash`, `monitor` (off by default), `schedule_wakeup` (off by default) and `task_stop` tools |
| `subagents` | model-only `subagent` tool (`general-purpose`, `explorer`, `reviewer`, plus trusted `.pi/agents/*.md` and `~/.pi/agent/agents/*.md`) |
| `branding` | `/theme`; welcome header and mascot |
| `transcript` | the transcript's tool look, where a collapsed tool call is one `⏺ Name(arg)` line with a `⎿` summary |
| `agent-view` | `/agent-view` (what `←` twice dispatches) |
| `remote` | `/remote-control` |
| `help` | `/help`, `/status`, `/context` |
| `vibes` | spinner verbs |
| `skills` | choose `/skill:name` from autocomplete anywhere in a terminal draft; selected markers show scope, package provenance, and instruction-file location, and delete as one unit. Typed or pasted references remain ordinary text, including at the beginning. |
| `prompt-assist` | `/prompt-assist`; prompt suggestions and automatic session titles with a selectable Pi model; manual rename stays available |
| `web` | `/web`; the `websearch` (Exa or OpenAI) and `webfetch` (Exa) tools |
| `memory` | `/memory`; the model-only `memory` tool (off by default), which keeps Memories of the Project across sessions |
| `accounts` | `/accounts`, `--models`, `--scoped`; named OAuth/API-key accounts and Active model selection in one chooser |
| `paste` | a ctrl+v image in the prompt shows as `[Image #N]` where pi would insert its temporary file's path, and is sent to the model as an image; pasting the same image again right after shows its file. Pasted text is left to pi. A long paste shows as its `[paste #N …]` marker and is sent in full. Agent view's composer has its own marker, where a paste over 800 characters or 2 lines shows as `[Pasted text #N +L lines]` |

Prompt assistance defaults to **OpenCode Go / Claude Haiku 5.5**, independently of your coding model.
Use **`/prompt-assist`** to open the built-in Pi TUI picker, showing the current enabled state
and model. Its first option turns assistance on or off. **Choose model** opens a searchable list of
available, authenticated Pi chat models, including custom providers. The toggle remains available without model credentials. **`/prompt-assist provider/model`** selects one directly (Tab completes IDs), and
**`/prompt-assist default`** saves Haiku 5.5 even without OpenCode Go credentials. In that case,
assistance is unavailable until you sign in with **`/login`**. **`/prompt-assist off`** disables both prompt
suggestions and automatic session naming; **`/prompt-assist on`** enables them again. Disabling
cancels pending assistance requests and clears ghost text, without changing your draft or an
existing session name. Model selection does not implicitly enable assistance. Both the enabled
state (on by default) and the selected model are saved globally in `~/.pi/agent/bluclawd/prompt-assist.json` (under `$PI_CODING_AGENT_DIR`
when overridden) for future sessions and package updates. Changing it leaves the main coding model unchanged.

After a response has finished, including retries and queued work, assistance
requests a dim next-prompt suggestion in the empty editor, without requiring you to type first.
It also refreshes the suggestion when resuming or reloading a conversation. While typing,
continuations are requested after a 700 ms pause. Background requests allow up to 30 seconds.
Suggestions target **2–12 words** and have a 64-output-token budget.
**Right arrow (`→`)** or **Tab** accepts without sending;
**Enter** submits the accepted text, and **Esc** dismisses. Without a visible suggestion, Right arrow
keeps its normal cursor movement. Command and file
completion takes priority. Prompt assistance sends up to 1,500 characters of the draft and a
short excerpt of recorded user input to the selected provider. It records the editor text
before skill, template, and long-paste expansion. That record stays with the session and is
excluded from the coding model's context. The excerpt skips messages without a typed record,
including older messages. OpenCode receives the pi session ID in its `x-opencode-session`
routing header. Unavailable models produce a warning.

In the TUI, an unnamed session starts generating an English **2–5 word noun-phrase title**
when you submit its first typed prompt. The background request uses the first 1,500
characters of the recorded text and a 32-output-token budget. The title appears on the
editor's upper border while idle.
An empty session has no topic to name yet. Rename it at any time with pi's
**`/name Your title`**, or **Ctrl+R** in agent view. Automatic naming never replaces a manually
assigned name, including one assigned while generation is still running.

**Web.** `websearch` sends a search to one of two search providers: Exa, which returns ranked pages with
highlights, or OpenAI, which returns a short cited answer plus its sources through the ChatGPT/Codex
login pi already holds, whatever model you chat with. Store the Exa key like any other pi key.
Run **`/login`**, pick *Sign in with an API key*, then **Exa**. Pi saves it in `~/.pi/agent/auth.json`, where a
`!command` value, for example `"!security find-generic-password -ws exa"`, keeps it in the Keychain
instead. Pi can also use `EXA_API_KEY` for search. Sandboxed shells run without that variable.
When the orchestrator's sandbox is off, its shells inherit the variable if it is set.
Each OpenAI search spends Codex quota. `webfetch` reads up to 10 known URLs through Exa. **`/web`** opens a searchable
picker for the provider and for the Codex model OpenAI searches run on; **`/web exa`**,
**`/web openai`** and **`/web status`** work without it. The model can pick a provider per call;
when one cannot answer (rate limit, outage, no credits, no login), the other one does, and the
result says so. The choice is saved in `~/.pi/agent/bluclawd/web.json`. [ADR-0004](docs/adr/0004-bluclawd-ships-its-own-web-tools.md)
explains why bluclawd ships its own web tools.

## Provider accounts

Run **`/accounts`** to open the unified **Accounts/Models** chooser. Type to search providers and
see connection status and active-account names; press **Tab** to move between sections. Choose a
provider, then **Add account…** to sign in with OAuth or an API key.
Give each account a name such as Personal or Work. A successful sign-in activates that account,
and the previous login stays saved. **Save current login…** names the login already
stored by Pi. A matching login updates the active account with the name you enter.
When the current login changes and `/accounts` cannot tell whether it belongs to the active
account, it offers to save it under a new name before saving or switching. This can happen with
Anthropic or GitHub Copilot logins whose tokens have no comparable identity. Cancel keeps both logins.
Select a saved account to switch. `✓` marks the active account.
**`/accounts provider-id`** opens that provider directly, for example `/accounts openai-codex`.
Removing an inactive saved account requires confirmation; the active account cannot be removed.

Open **Models** directly with **`/accounts --models`** to browse across connected providers, or
**`/accounts --scoped`** to start in the read-only native Scoped view, not Edit scope.
These routes use the same Accounts/Models chooser and require the terminal UI. Use one route flag
alone, or a provider ID alone; unknown flags, providers, and combined arguments show usage guidance
without changing accounts.

**Models** groups the catalog by provider and shows each active account. Type to search, use
**Ctrl+P** to cycle provider filters, **Ctrl+S** for All/Scoped, and **Enter** to use an available
model. **Active model**, **Scoped**, and **Unavailable** are separate labels. **Ctrl+A (Show all)**
reveals models outside scope without changing scope. Successful sign-in opens that provider's
Models; choosing a model is optional, and closing the chooser keeps the login. Model selection
changes only the current session's Active model, not scope or defaults. Account switches refresh
availability and warn about lost access without substituting a model or changing scope.
The built-in `/login`, `/model`, and `/scoped-models` commands and native model-selection shortcuts
remain host-owned and unchanged. The `/accounts` routes are bluclawd entry points, not overrides
of those commands; this chooser does not edit scope or defaults.

Scope display is verified on unmodified stock pi **1.5.2** using the public
`ExtensionCommandContext.scopedModels` and `modelRegistry.getAll()` / `getAvailable()` contracts;
explicit selection uses `ExtensionAPI.setModel()`. An empty host scope means unrestricted
available models. A nonempty scope keeps its membership even when every member is unavailable.
Those present in the host snapshot stay visible but cannot be selected. References absent from
that snapshot cannot be reconstructed. Reopening reads the current command context, including
after native scope changes, `/reload`, or session replacement. Native cycling, startup precedence,
and scope/default persistence remain pi-owned; the chooser does not infer startup intent.
See [Accounts compatibility and verification](docs/accounts-compatibility.md) for the exact
published package set checked, extension contracts, reproducible checks, and installation limits.

Accounts are per provider. Switching OpenAI does not change Anthropic, Exa, or another provider.
The model, conversation, settings, and extensions stay unchanged. Changes apply to the shared Pi
credentials, including other sessions and future background requests; wait for other Pi sessions
to finish requests before switching. The command refuses changes while this session or its
background subagents are running. Use `/accounts` rather than `/login` to add another account;
`/login` replaces the currently active login. Environment variables and provider configuration
can override stored API keys; accounts manage stored logins, not ambient AWS profiles or other
external credential sources. Providers without interactive sign-in can only save an existing
stored login. Adding accounts requires the terminal UI; saved-account switching also supports RPC UI.

Saved credentials and account names are stored in `~/.pi/agent/bluclawd/accounts.json`, with
owner-only file permissions, alongside Pi's active credentials in `auth.json`. Both follow
`PI_CODING_AGENT_DIR`. These are local plaintext credential files, not an encrypted keychain;
do not share them or commit them. Entered keys and authorization codes are masked and are not
sent into the conversation. OAuth sign-in shows the provider's URL or device code; open it in
the browser account you want to add. Pi refreshes tokens. Switching away saves the latest
refreshed credential when `/accounts` can match it to the active account.

## What it adds

bluclawd adds these names and behaviours on top of pi's own commands:

| Command | What it does |
|---|---|
| `permissions.deny`, Alt+M | deny rules block matching tool calls; the footer shows pi's `defaultProjectTrust` (`⏵⏵ always` / `⏸ ask` / `✕ never`) and Alt+M cycles it; see [Permissions](#permissions) |
| `/tasks` | background tasks dialog: shells (`run_in_background`, Ctrl+B on the model's running bash, or a foreground command past its `timeout`), monitors, subagents (`subagent` with `background: true`), pending wake-ups (`schedule_wakeup`, `x` cancels one), and the model's bash still running in the foreground once it has run 2s (marked `foreground`, with `x` to kill it). The session's finished runs appear under **Done**. Enter shows a task's output tail, `x` stops it and tells the model without starting a turn, and updates wait while the dialog is open. The model's bash is bluclawd's. Its `timeout` is in seconds, as in pi, and is 2 minutes by default. With background tasks enabled, a command still running at its timeout moves to the background, as it does on Ctrl+B after 2s or when you send a message. If a command starting with `sleep` reaches its timeout in the foreground, bluclawd kills it. The model reads a task's output file with `read`. The footer pill counts the running shells and monitors; ↓ from an empty prompt selects it and Enter opens the dialog. A shell writes its whole output to a file named in its start result and exit notification; `task_stop` stops shells, monitors, and background subagents (`sub_*`), and cancels wake-ups (`w*`). `schedule_wakeup` is for orchestrators only, not runs, and is off by default (see [Tools off by default](#tools-off-by-default)). It schedules a turn of the agent's own from `prompt` plus `delay` in seconds or `at` a local `HH:MM` (its next occurrence), due between 1 minute and 24 hours from now. When it is due, a notice carrying the prompt and due time starts the next turn, after the running one ends. Wake-ups are kept in the session log. They survive a reload and a reopen of the session (`/resume`, or pi started on its file), and one that fell due while the session was closed fires once, late, saying when it was due. Ending the session cancels them: a quit, `/new`, a `/resume` of another session, a fork (the fork gets none), navigation with `/tree`, or a stop of its row in agent view. Restoring the conversation with `/rewind` keeps pending wake-ups. An interactive pi that crashes, or is ended by a signal bluclawd did not send (a closed terminal, a `kill`, a logout), keeps them. An interactive session with a session file and pending wake-ups starts the daemon if needed and hands it a copy of them. When a wake-up falls due with that pi gone, it waits for the daemon to reopen the session in agent view's tmux. A job notifies the model once when it exits, and once more if it goes quiet for 45s on what reads as an interactive prompt (`(y/n)`, `Press Enter`, …). The `monitor` tool is bluclawd's `Monitor` and is off by default (see [Tools off by default](#tools-off-by-default)). It turns each stdout line of a long-running command, or each frame of a WebSocket (`ws`), into an event that wakes the model. Its stderr goes to the output file. Every monitor expires after `timeout_ms`, 5 minutes by default and at most 30, with one notice so the model can re-arm it |
| `subagent` tool | Model-only delegation to one run, a `tasks` batch, or a `chain` of steps. A run starts fresh with a role or forks its orchestrator's conversation. Each run uses eligible tools from its orchestrator and follows its sandbox at Admission. Runs can delegate up to `subagents.maxDepth` (3 by default). `subagents.maxActive` limits how many runs work at once across the machine (20 by default). See [Subagents](#subagents). |
| `/rewind` (or Esc twice on an empty prompt, when pi's `doubleEscapeAction` is `"none"`) | bluclawd's rewind, with a file checkpoint per message you send. It lists your prompts newest first with what each changed (`a.ts +3 -1`, `No code changes`, `⚠ No code restore`), then Restore code and conversation / Restore conversation (the prompt returns to the editor) / Restore code / Never mind. If code restore would delete files, it lists their paths and asks for confirmation. Restore changes only the working tree and keeps the staged index. If the current files cannot be checkpointed, Restore anyway restores checkpointed files without deleting later additions or saving an undo checkpoint. The current files are checkpointed first and listed as `(before rewind)`, so `/rewind` undoes it. Stock pi's `/tree` navigates the conversation. `/rewind` also restores checkpointed file changes, including edits made by hand or through a shell. Untracked files that Git ignores stay out of checkpoints and are left alone. A restore can remove new files recorded by the scans around `write`, `bash`, or `powershell` calls. New files outside those scans stay, including those added by hand, by Integration, or by a background shell after its call returns. Checkpoints are git commits kept under `refs/bluclawd/checkpoints/<session>/`. Each session keeps its newest 50 checkpoint refs across conversation branches. Another session's refs are pruned after 30 days. A message waits for any active capture before taking its checkpoint. If capture fails in a Git repository, bluclawd warns which prompt has no code restore. Esc twice is pi's own key. With `doubleEscapeAction` unset or `"tree"` it opens pi's `/tree`, with `"fork"` pi's `/fork`; only `"none"`, which leaves pi nothing to run, gives it to `/rewind`. `/rewind` as a command works whatever the setting |
| `←` on an empty prompt (or `/agent-view`) | agent view: background sessions in Needs input (blocked on a prompt) / Working (a turn running) / Idle (nothing running) bands (empty ones hidden; ctrl+s groups them by directory, this one first, and is remembered), one line each: `✻`/spinner/`∙` and name, what it is doing (a working session's current tool; an idle one with a wake-up pending, when the earliest is due: `wakes 14:05`), age. Type a task and press enter to start a background session (ctrl+enter starts it and switches to it), shift+enter / alt+enter / ctrl+j adds a line, pi's external-editor key (ctrl+g by default; `app.editor.external` in its `keybindings.json`) writes it in the editor pi opens (its `externalEditor` setting, else `$VISUAL` or `$EDITOR`), ctrl+v attaches a clipboard image to the new-session composer, an unknown `/command` is sent as the task, `!<command>` runs it in your shell as a row of its own (its last output line while it runs, then done, `exit N — …` or stopped; enter shows its output, ctrl+x stops it then removes the row, and it is never run again), space peeks and replies (the reply is the session's next prompt, `/stop` stops it; a reply draft is kept per session), enter/→ switches this terminal to any session at once, including Working and Needs input (see [Session switching](#session-switching)), ↑↓ wrap, alt/ctrl+↑↓ jump between bands, alt+1-9 opens the Nth session in the focused one's directory, ctrl+x stops then deletes (this terminal's own session too, and the terminal then moves to agent view; an orchestrator's runs go with it), the user's open runs fold into a `▸ N subagents` line under the session row. Enter shows and hides the tree, with runs indented under their orchestrators, ctrl+t pins, ctrl+r renames, shift+↑↓ reorders the Pinned band and directory view (Needs input, Working and Idle always list most recent first), `s:<state>` / `n:<name>` filter (ctrl+f turns the text into a name search), `/resume` brings a past session back and opens it, `/model <name>` (or `default`) sets the model for new ones, `/cd <dir>` sets the directory they start in (relative to the current one; bare `/cd` goes back), tab completes the model or directory (several matches are listed, and ↑↓ and tab or enter pick one), typing `/` lists these commands (↑↓ to pick, tab or enter completes one that takes an argument, enter runs the rest), the hint line starts with the mode new ones start in (`⏵⏵ always` or `✕ never`; nothing at pi's default, `ask`), `?` shows the shortcuts, esc returns to your session, and ctrl+c twice (or `exit`, `/exit`) leaves tmux with the sessions still running, except the one `pi` started in this terminal, which ends with it while idle. The footer shows `← for agents` / `← N agents` / `← N done`, and `Press ← again to open agents` after the first press. A background session with a prompt keeps running after its terminal detaches or closes (see [Session switching](#session-switching)). A `!<command>` row disappears when agent view's private tmux server exits. The local daemon (`daemon/`, a Unix socket in `~/.pi/server`) lists sessions, reopens them for wake-ups, and queues runs and launches their hosts. Agent view restarts the daemon if the newest file modification time under its `daemon/` directory is later than the running build's. If the times match, a higher pi version triggers a restart. Switching to an older Git branch can update file times, so the checkout can count as a newer build. A session that was idle when its pi quit is kept as a row with no process, and it resumes when opened or replied to; every row stays until ctrl+x deletes it |
| `/remote-control` | bluclawd's Remote Control, for every agent-view session. A phone app, a PWA the daemon serves, lists them in agent view's bands, shows a session's conversation and its reply as it streams, sends it a prompt, stops its turn, starts sessions, switches the model, and notifies you; a message once sent is never edited from the phone, only stopped. `/remote-control` turns it on and shows a QR code that pairs your phone; once on, it offers a menu: pair a new phone, the paired phones (remove one or all), start at login (macOS), turn off. See [Remote control](#remote-control) |
| `/prompt-assist [on\|off\|provider/model\|default]` | enable or disable prompt suggestions and automatic session naming, or choose and save their Pi model without changing the coding model |
| `/status`, `/context` | `/status`: model, auth, project trust; `/context`: context window usage (session file, messages, tokens and cost stay in pi's `/session`) |
| `/theme` | bluclawd's theme picker: Auto (match terminal), Dark / Light mode, their colorblind-friendly and ANSI-only variants (bluclawd's six palettes, with mascot cyan as the accent except in the ANSI-only variants, which use the terminal's cyan or bright cyan), then every other pi theme; the focused theme previews live over a `demo.js` diff, Enter saves it, Esc restores the saved one. `/theme <name>` sets one directly |
| `exit`, `/exit`, `quit`, `:q`, `:q!`, `:wq`, `:wq!` alone at the prompt | case-insensitive in every interactive session. They quit pi outside tmux. In tmux they end a normal session or detach from a background session (see [Session switching](#session-switching)) |
| `/help` | input shortcuts, deny rules and the `subagent` tool, plus grouped commands, prompt templates and skills |

Ctrl+B moves only the current session's foreground shells to the background.

bluclawd draws no footer of its own. Its footer items go through pi's `setStatus`, keyed so they
sort in this order: `⏵⏵ always (alt+m to cycle)`, then the background-task pill,
then `← for agents`. pi's own footer shows them on one line. For the ccstatusline
status line, install [pistatusline](https://github.com/christophesamueldhp/pistatusline). It draws
the same items under its lines, and the subagent panel as a block below them. Under pi's own footer,
which flattens every status onto one line, the panel stays below the prompt.

While the agent works, "Working..." becomes one of bluclawd's 186 spinner verbs, a new one
each turn until all have shown. The order resets on `/new`, `/resume`, or `/reload`.
The spinner shows your interrupt key and updates the elapsed time every second, as in
`Pondering… (12s · escape to interrupt)`. bluclawd's prompt editors keep the spinner in the
prompt's top border, as pi's own editor does.

The welcome header is bluclawd's, with the mascot beside name, model and cwd. In the
fullscreen renderer the mascot randomly skips, jumps, looks around, spins, or waves when pi starts.
Set `"prefersReducedMotion": true` in settings to turn off the animation.
The mascot keeps all four legs visible throughout, including when it crouches or skips.
In look and spin, it turns to show its shaded far side.

For a quieter start, set `"quietStartup": "header"` in `~/.pi/agent/settings.json`. It hides
pi's startup details (the `Model scope` line and the `[Context]`, `[Skills]` and `[Extensions]`
blocks) and keeps bluclawd's welcome header. `true` hides the same details: bluclawd's welcome header replaces pi's built-in header either way.
bluclawd still shows its welcome header. bluclawd does not change your settings itself.

Wake-up scheduling, subagent Resume and Integration, and collaborator messages show a one-line
result summary in the transcript. Ctrl+O toggles the full results with pi's default keybindings.

### Tools off by default

`monitor`, `schedule_wakeup` and `memory` are off by default. Few sessions call them, and a
declared tool's text goes with every request. Turn one on with pi's own setting, for example
`"defaultTools": ["+monitor"]` in `~/.pi/agent/settings.json`, or for one session with
`pi --tools +monitor`; `"defaultTools": ["+schedule_wakeup", "+memory"]` turns on the other two.
The `+` adds a tool to the tools you have; a plain `--tools monitor` would leave it the only one.
Tools are chosen when a session starts and stay as they are while it runs, so the provider's prompt
cache holds.

- Without `monitor`, background shells, `/tasks` and their notices still work.
- Without `schedule_wakeup`, the agent cannot schedule a wake-up; one scheduled before still fires,
  and `/tasks` or `task_stop` cancels it.
- Memory needs both the `memory` tool and `/memory` on. The Memory index and the guidance on keeping
  Memories reach the model only then. Without the tool, `/memory` still lists and deletes Memories,
  and says the tool is off.
  Project Memory directories live in `bluclawd/memory/projects` under the pi agent directory.
  Each name uses the Project path with slashes replaced by hyphens, then a hyphen and the first
  eight hexadecimal digits of its SHA-256 hash. On first use, Bluclawd moves the old directory
  or symlink to the new path if that path is free. A symlink still points to the same directory.
- The first session that finds a pending wake-up without `schedule_wakeup`, or the Project's Memories
  without `memory` (and `/memory` on), tells you once, with the setting that turns the tool on; the
  model is not told.

When pi or the daemon reads wake-ups from a session log, bluclawd skips and logs entries with
invalid wake-up IDs. The daemon writes these warnings to `~/.pi/server/wakeups.log` by default.
If you set `PI_SERVER_DIR`, the log is at `$PI_SERVER_DIR/wakeups.log`. Otherwise, if you set
`PI_CONFIG_DIR`, the log is at `$PI_CONFIG_DIR/server/wakeups.log`.

After three failed attempts to reopen a session, the daemon logs the session file and the reason
in `wakeups.log`. It keeps the pending wake-ups so they can fire when the session next opens.


## Updating

```bash
npm update    # bump the @earendil-works/pi-* peer/dev dependency versions
npm test      # confirm nothing broke against the new pi
```

There is no upstream merge here. This repo owns no pi source to merge into.
This repo still depends on pi's internals in one way. `ext/_shared/` and
`daemon/ansi.ts` vendor a handful of small pi functions and tables that pi does not export publicly
(`stripAnsi`, the built-in slash-command list, a security-relevant path
resolver). Each is documented in its own file with what drifts
if pi changes it. Most drift is cosmetic, such as a stale `/help` line. One file
(`path-resolve.ts`) is copied whole rather than trimmed because it backs
permission rule matching. `npm run typecheck && npm test` after a pi version
bump is what would catch a break.

## Running and checking it

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # biome check .
npm test            # vitest
scripts/rerun-failed.sh [report.json]              # rerun failures from a Vitest report at low worker count
scripts/check-at.sh <commit> [vitest args...]     # check a commit in a detached worktree
node --experimental-strip-types scripts/probe-extensions.ts   # what each extension registers
```

Real-pi tests and delegation eval trials record their owner in their temporary directory. Before starting
pi, either one stops the private daemons and tmux servers left by dead test processes, then removes
their directories.

To see how long each extension's handlers take, start pi with `BLUCLAWD_TIMING=1`. Every handler call,
and each agent-view pane `heartbeat` that a timer runs, is appended to
`~/.pi/agent/bluclawd/timing.jsonl` (under `$PI_CODING_AGENT_DIR` when set) as
`{pid, ext, event, ms, sinceProcessStart}`; a pi's prompt is ready at the end of its last `session_start`.
A pi in agent view's tmux takes the variable from the pi that started that tmux server.
Without it nothing is wrapped or written. Summarise the log per extension and event, slowest first:

```bash
jq -s 'group_by(.ext, .event) | map({ext: .[0].ext, event: .[0].event, calls: length, total_ms: (map(.ms) | add | round), max_ms: (map(.ms) | max | round)}) | sort_by(-.total_ms)[]' -c ~/.pi/agent/bluclawd/timing.jsonl
```

To see where a subagent run's start stalls, start pi with `BLUCLAWD_DIAG=1`. Its runs' hosts and pis keep the
variable; a pane run's host takes it from the daemon, which takes it from the pi that started it. Each start phase
is appended to `~/.pi/agent/bluclawd/diag.jsonl` as `{t, pid, phase, ...}`: the orchestrator's containment
self-test (`orchestrator.containment`), the host's start and its pi's spawn (`host.start`, `host.spawned`), the
pi's load and its tools (`child.load`, `child.configured`), the sandbox's preparation (`sandbox.prepare`) and
each confined command (`sandbox.command`, with its error if it failed). The self-test, the preparation and each
command also log a `.start` phase, so one still running shows. The real-pi tests turn it on, and a wait that
times out prints the end of this log with each run's state.

## Session switching

Agent view needs [tmux](https://github.com/tmux/tmux) 3.3 or newer. Every session is a full interactive pi of its
own, running in a private tmux server next to the daemon's socket (`~/.pi/server/tmux.sock`).
Interactive `pi` outside the private server starts a pane in that server and attaches to it. If you
run `pi` in your own tmux, the private session opens inside your tmux pane. All sessions run at once,
and enter/→ in agent view switches the terminal to another session
with no delay. Nothing waits, nothing is interrupted, and the one you left keeps working. A new
session from the composer is a new pane with the task as its first prompt; ctrl+enter switches to
it. Exit keys follow bluclawd's split between a normal session and a background one. The
session `pi` starts in a terminal is normal until ← opens agent view. Ctrl+c twice, ctrl+d twice,
`exit` or `/exit` end it, and so does closing its terminal. Every other session is a background
one. Ctrl+c twice, `exit` or `/exit` leave tmux while it keeps running, even with the terminal
closed, and so does a single ctrl+d; running `pi` again starts a new session and lists them all.
Ctrl+c while a turn runs stops the turn, and `/quit` ends any session. Ending a session kills a
turn in progress with its pi, and the session stays listed as a stopped row. In agent view,
ctrl+c twice or `exit` leave tmux. If the current session is idle and started in the terminal, it ends.
Ctrl+x on a running session ends its pi and keeps its row as
stopped, and a second press deletes the row; on this terminal's own session the first press stops
its turn and the second moves the terminal to agent view with no session of its own once the session you came from is deleted. The list can be empty, and esc quits from
there. A session nothing has been asked in yet ends when its terminal leaves it. A peek reply is
the session's next prompt. tmux runs with no prefix key and no status line, passing keys through as CSI u.

`/new` keeps the previous saved session as a stopped row and gives the new session its own row.
Open the old row with enter or → to resume it.

Press ctrl+x twice on a band header to delete its sessions. This skips the viewing session and
sessions still starting. For each session you delete, the daemon asks its pane, RPC, and nested
runs to stop. After five seconds it kills any remaining run hosts, then ends the session's pi.

If a pane stops sending heartbeats, agent view keeps its row while the pane still exists.
Opening that row switches to the pane, even after the daemon restarts. A deleted row stays
hidden after a restart, including when its old pane sends a late heartbeat.

With tmux missing or older than 3.3, pi stays in the terminal and warns at startup. Press ← on an
empty prompt or run `/agent-view` to see the warning again. The warning names an older installed version.

An empty foreground prompt opens agent view with one ←. Just after editing text or navigating
history, it asks for a second press so you do not leave the conversation by accident.

## Remote control

The daemon serves a phone app on `127.0.0.1` only (port 7878, or `"remote": { "port": … }` in
settings); the phone reaches it over [Tailscale](https://tailscale.com), never the LAN or the
internet. Once, on the Mac, install Tailscale and log in, then run `/remote-control` in any pi
session. It offers to run `tailscale serve --bg 7878`, which gives this Mac an HTTPS address on
your tailnet, and shows that address, a QR code and a 6-digit code under it (10 minutes, single
use), drawn in the terminal's own colours. Scan it with the camera on a user-owned phone connected
to your tailnet. The daemon refuses requests through Tailscale Funnel and requires Tailscale's
user identity for remote requests. Tailscale omits that identity for tagged devices. If Funnel
is on for the port, `/remote-control` explains why those requests are refused. A browser on the
Mac can still open the app at `http://127.0.0.1:7878` or the configured port.

On an iPhone, Safari then shows how to add the app to the Home Screen (Share, then Add to Home
Screen). Open it from there and type the 6-digit code, once. iOS gives a Home Screen app storage of
its own, apart from Safari's, so it is the app that pairs, and only it gets notifications. "Use in
Safari instead" pairs Safari itself with the QR code's secret, unless the app paired first. On
Android or a computer, the link pairs the browser at once, as it carries a one-time secret, and the
app added to the Home Screen from it opens already paired. If you can't scan, type the 6-digit code into
the app. Incorrect, expired, and used-up codes get the same error on the phone. If pairing fails,
run `/remote-control` again for a new code. After five incorrect attempts, the 6-digit code stops
working and macOS shows a notification. The daemon rejects pairing request bodies larger than 4 KiB
before checking the code or QR secret.

On the iPhone, turn on VPN On Demand in the Tailscale app, so the phone is on your tailnet whenever
you open bluclawd, and keep the Mac awake on power. In System Settings, open Battery, then Options, and turn on Prevent
automatic sleeping when the display is off. If the app cannot reach the Mac, it says so and keeps
retrying; it stays paired.

The phone sends its token in an authorization header, including for live updates. The daemon keeps
only its hash in `~/.pi/server/remote.json`. If your tailnet has Serve or HTTPS certificates turned
off, `/remote-control` shows the link that turns them on, once for the tailnet. For more than one
Mac, add one Home Screen app per Mac. Each has its own ts.net address and pairs on its own.

Once remote control is on, `/remote-control` shows a menu:

- **Pair a new phone**: a new QR code (and 6-digit code).
- **Paired phones (n)…** shows when each phone paired and was last used. Select a phone to remove it,
  or choose **Remove all phones** to remove every phone paired when you confirm. Either action cancels
  any pending QR code and 6-digit code. Removed phones have to pair again. Device names are shown
  without terminal escapes or control characters, up to 64 characters.
- **Start at login: on/off** (macOS): starts the daemon at login with a LaunchAgent
  (`~/Library/LaunchAgents/dev.bluclawd.daemon.plist`, its log in `~/.pi/server/daemon.log`), so
  the phone reaches the Mac before any `pi` has run.
- **Turn off remote control**, once confirmed. It leaves `tailscale serve` in place;
  `tailscale serve --https=443 off` removes it.

The Mac is the root. A phone can disconnect only itself, which signs it out, never another;
`/remote-control`'s Paired phones removes the others.

Started at login, the daemon runs the node and pi that last ran `/remote-control`. After moving
either, as a node upgrade does, running `/remote-control` points it at the new ones for the next
login. The LaunchAgent runs the daemon through your login shell, or through zsh in place of fish or another
shell that is not POSIX. That shell reads your login profile (`~/.zprofile`, `~/.profile`) but not
`~/.zshrc`. An API key exported only in `~/.zshrc` is then missing from a
session the phone starts before any `pi` has run since login. Every session shares
one tmux server that keeps the environment it started with, so the key is also missing from every session started after it,
on the Mac too, until that server ends with the last session.

The phone lists every agent-view session in its bands, with what it is doing. A session's chat
shows its conversation, replies with their markdown rendered (older messages load at the top),
and streams the reply in progress. It sends a prompt, which reaches the session at once, or within a few seconds right after a move or while an
older daemon still runs. Stop ends its turn, and the chat then says it was interrupted. A reply
starting with `/` runs as if typed in the session's prompt on the Mac, once the session is idle and
that prompt empty, but only for the commands bluclawd's Remote Control runs, which are those whose result is
the conversation itself. That is pi's `/compact`, `/new` and `/reload`, and any prompt template or
skill; every other command (a selector such as `/model` or `/resume`, `/tree`, `/fork`, an
extension's) runs only on the Mac, and the phone's autocomplete lists none of them. A session closed on the Mac shows as disconnected, read only.
Only the Mac opens it again, and the phone follows it there by itself. While no terminal on the Mac shows pi, the
phone only reads ("pi closed"). Sessions still running in the background are listed and notify,
but nothing is sent, stopped or started until a terminal shows pi again. Start begins a new one in a
recent or typed directory. Tapping the title shows the model,
context and the session's own tokens and cost, and from there you switch the model and pin or rename the session. The
phone shows no plan usage that pistatusline does not show on the Mac. A session waiting on a dialog says so, and is
answered on the Mac. Enable notifications to hear when a session finishes or needs you.
On iOS they work only in the app opened from the Home Screen, on iOS 16.4 or later. A phone with the app open
in the foreground, on any screen, gets none; your other phones still do.

A prompt to a running session can carry up to four images (+ beside the reply field); a new
session's first prompt is text only. The images in a conversation, a prompt's or a
tool's (`read` on a PNG), show as thumbnails as they scroll into view; tap one for full screen.
The model gets a phone's image as it gets a pasted one. The Mac shows neither as a picture, in
any terminal. Pi draws only a prompt's text, though a pasted image at least leaves its `[Image #1]`
marker in it, and so does a phone's. It draws a tool's image only outside tmux, and every
agent-view session runs in tmux, where pi turns image protocols off and does not wrap them for
tmux's passthrough.

A paired phone can read every session, tool output included, and prompt any of them. It can
also send a plain `!command` line to an idle session. Pi runs it as you on the Mac, outside the
sandbox. The phone's token does not expire. Revoke it under **Paired phones** in `/remote-control`.

The phone cannot work without the daemon running and the Mac awake. Opening agent view, starting a run,
or running `/remote-control` starts the daemon if needed. Handing off pending wake-ups or saving a row
after its session exits also starts the daemon if needed. A client that starts the daemon waits up to
about 15 seconds for it to answer. If the process exits early, the client checks whether another opener
started the daemon before reporting failure. With autostart on, the daemon starts at
login. After a reboot without autostart, the daemon can reopen closed sessions for due wake-ups once
it starts. A new bluclawd reaches the phone once the daemon restarts,
which agent view and `/remote-control` do when they find its code changed.

## What this layer cannot do

These limits are recorded so nobody re-litigates them. Each was found by running the thing, not by
reading the API:

- **`registerCommand` has no alias field.** Agent view handles the exit words in a
  terminal-input listener. On Enter, it rewrites the draft to `/quit` or detaches the terminal.
- **Pi reserves its thinking-level shortcut.** Stock pi binds Shift+Tab to
  `app.thinking.cycle` by default and rejects a conflicting extension shortcut. bluclawd
  cycles project trust with **Alt+M**.
- **Pi's `ThemeColor` tokens are fixed.** bluclawd's theme `vars` supply values for those tokens.
- **A theme contributed through `resources_discover` cannot be the startup
  theme.** pi resolves the configured theme before that hook runs, so it falls
  back to dark and prints "Theme not found". The theme is declared in
  `package.json`'s `pi.themes` instead, which pi registers before startup.
- **`/theme`'s Auto follows only terminals that report light/dark switches.**
  pi has no extension API for a light/dark pair setting. `/theme` saves the
  pair, shows the theme for the terminal's current appearance, and follows the
  terminal's switch reports (mode 2031) itself until pi restarts and follows the
  pair on its own. A terminal that sends no such reports gets the other theme
  only at the next start. The picker lists pi's other themes after bluclawd's six.
- **Agent view uses stock pi's sessions.** Row text comes from each
  session's own output, and its state from pi's own signals (a model error is Failed, an
  interrupted turn Stopped, a blocking prompt Needs input). Nothing is added to the system
  prompt and there is no Haiku-class summary, so it works with any provider. There are no pull-request badges (no Ready for review band), no `@repo` / `@agent` mentions, and no worktree isolation for background
  sessions, and there is no mouse support.
  A peek reply cannot answer a session's open dialog, which enter opens to answer. The Idle band
  can show live sessions and saved sessions with no pi process. Open a saved session's row to resume
  it. `tab` does not browse subagents.

## Subagents

An orchestrator is the session or run that launches a run. Each run starts its own pi session, stores
its Report when its work is Settled, and exits. Its session, Reports, and any retained worktree are
available for Resume. A run with `subagent` can launch nested runs in its workspace. When its pi is
idle and its nested runs are still working, it is Waiting. It sends its Report to its own orchestrator
after its nested runs settle or stop. See [ADR-0015](docs/adr/0015-runs-follow-their-orchestrator-and-nest.md).

Set `subagents.maxDepth` in `~/.pi/agent/settings.json`. The user's session is depth 0. The limit is 3
by default, and a limit of 1 allows only the user's session to delegate. At the limit, a run has no
`subagent` or `subagent_integrate` tool. Admission refuses launches past the limit. An invalid value
warns and uses 3. Project settings cannot change the limit.

Pane runs are enabled by default when the user's pi session is interactive and in agent view's tmux.
You can open, watch, and type in a pane run. A user's session in print, JSON, or RPC mode launches RPC
runs throughout its tree. To turn pane runs off, set `subagents.panes` to `false` in the global pi
`settings.json`. Bluclawd ignores the project
setting and warns once. Launch, Resume, and recovery of an unstarted generation use the current
settings and pane. A generation that already started keeps its host. Agent view's runs fold lists
open runs under the user's session, with each nested run indented under its orchestrator.
See [ADR-0013](docs/adr/0013-runs-run-in-panes-again.md).

The model calls `subagent` in one of three forms.

- `{ "agent": "explorer", "task": "…" }`: one run, with optional `name`, `cwd` (its own directory,
  relative to yours), `model`, `thinkingLevel`, `agentScope` and `background`. Omit `agent` to fork
  the conversation. A fork accepts `tools` and `disallowedTools` and inherits the model and thinking
  level.
- `{ "tasks": [{ "agent": "…", "task": "…" }, …] }`: a batch run side by side. One combined report
  (at most 16 KiB) comes once all have finished; a manifest lists every member's status, Report and
  transcript as they settle. A member may be a fork. A member that fails leaves its siblings working.
  In a batch with two or more writers, each writer must give `paths` with files or directories
  relative to its repository root. Admission refuses the entire batch if a writer omits its
  declaration or if two writers claim the same path or a directory and a path inside it. Path
  comparisons follow the filesystem's case rule. Use paths inside the repository without globs.
  Paths are optional for readers and for a lone writer. Integration lists changes outside a
  writer's declared paths in its preview and result and applies them under the usual rules.
- `{ "chain": [{ "agent": "general-purpose", "name": "w", "task": "…" }, { "agent": "reviewer", "task": "…" }, { "resume": "w", "task": "…" }] }`:
  steps one after another. Each step receives the previous step's Report. The orchestrator can find
  transcript paths in the chain manifest. When a step edits, all steps work in one worktree, one at a
  time. A failed, stopped or blocked step halts the chain. A review that finds defects has completed.
  Each step names a role or resumes an earlier step.

A Pane run or an RPC run can have a soft token budget, including a Nested run. Set `tokenBudget` to
a positive integer in the role's YAML frontmatter, on a single `subagent` call, or on an individual
`tasks` or `chain` entry. When the role and the call both set a budget, the smaller value applies.
Each Generation starts with the full budget, including when you Resume a run. With no budget set,
the run is unlimited.

The budget counts reported tokens, including cache reads and writes and turns you type into the
pane. A Forked run's copied transcript is outside the count. The run finishes the turn that reaches
the limit, then gets one more turn to write its Report without tools. Both turns can spend tokens
beyond the limit. If the run stores a Report, its first line shows the final count and the limit,
and its finished row in `/tasks` carries the `budget` tag.

A role run, including `reviewer`, starts fresh from its task. A forked run starts with the active
conversation of the session or run that launched it. On Anthropic, a full fork lets the first
request reuse the orchestrator's prompt cache. Pi announces the new working directory for an
isolated run. Other providers, including OpenAI Codex, and mismatched pi versions use a stripped
fork with recent user messages and final replies, up to 20,000 estimated tokens. A forked run can
launch roles within the depth limit.

Pane and RPC runs use the pi installation of the user's session at the root of their tree. New runs
and Resumes read the version on disk, so an upgrade at the same path takes effect without restarting
the session. Recovery uses the installation saved for that generation. If the installation is gone,
recovery reports `pi <version> is gone`. If an older generation has no recorded installation, recovery
reports that. Either failure leaves the run resumable. The Resume instruction starts the conversation
if the earlier generation never reached pi.

A foreground call waits for the Report, and Esc cancels the run; `"background": true` returns at once,
and the Report arrives as a notice that wakes the orchestrator. Progress a run sends wakes nobody; its
findings, questions and blockers reach the orchestrator as messages. At most `subagents.maxActive`
runs (20 by default) work at once across the machine. Set a positive integer in global settings.
An invalid value warns and uses 20. Both pane and RPC launches queue and take turns by the user's
session at the root of each tree. A run gives up its slot and keeps its process while Waiting, blocked
in a foreground launch, or idle in its pane. It takes a slot before starting its next turn or returning
a foreground result. When a Report wakes it, it takes the next free slot ahead of queued launches
and then receives the Report.

In print and JSON mode, bluclawd refuses `background: true` and `subagent_resume` because pi exits
before background work finishes. It also refuses chains with a `resume` step.

The run's pi enforces its admitted tools on every call, including calls from `codemode`.

- Set `tools` to name the tools a role may use. Omit it to inherit every eligible tool its orchestrator
  has, including web, user extension, and MCP tools. Use `disallowedTools` to remove specific tools
  in either case. Naming `subagent` in `tools` also gives the run `subagent_stop` and `subagent_resume`, so
  it can stop and resume the runs it launches; `disallowedTools` removes either one. A custom role that
  omits `tools` shows a warning on its first launch in each session.
  Add `tools` to a role that relied on the old read-only default.
- A run that only reads can work in its orchestrator's checkout. A run given `edit`, `write`, `bash`,
  or `subagent_integrate` normally gets an isolated Git worktree under
  `<getAgentDir()>/bluclawd/worktrees/<run>`. The baseline includes staged, unstaged, and untracked
  changes in its orchestrator's checkout at launch. For a nested writer, the baseline comes from its
  orchestrator run's worktree in the same repository.
  Admission refuses a writer outside a Git repository with a commit.
- In a trusted project, add `.pi/worktreeinclude` at the repository root to provision ignored files
  in new run worktrees. Use Git ignore patterns such as `/node_modules/` and `/local.json`, one per
  line. Bluclawd clones matched files where the filesystem supports copy-on-write and uses a plain
  copy otherwise. On macOS, `cp -c` handles the fallback to a plain copy. A nested run copies from
  its orchestrator run's worktree. The run's first message names any include pattern that matched
  no ignored paths. Workspace cleanup removes the copies with the worktree. They stay ignored by
  Git and Integration.

  **Secrets.** Listing a secret such as `.env` copies it into the worktree directory. The run's
  sandbox and its Default secret rules still apply when enabled.
- At Admission and each Resume, a run captures its orchestrator's live sandbox state and profile for
  that generation. The workspace and custom profiles limit writes to the run's worktree and private
  temp directory. The custom profile also lets the run read the orchestrator's custom read and write
  directories. With the read-only profile, the run uses the orchestrator's checkout without creating
  a worktree and can write only to private temp. If the sandbox is on but unavailable, the run refuses
  `write`, `edit`, `grep`, and `bash` with the reason. If the policy is valid, `read`, `ls`, and `find`
  can still use it. `/sandbox on` names the working runs the session admitted with the sandbox off.
  Those runs keep their current policy. See [Sandbox](#sandbox).
- With the sandbox off, a run's shell can write outside its worktree and read credential files
  and variables. It inherits the shell environment with `BLUCLAWD_*`, `PI_SERVER_DIR`, `TMUX`, and
  `TMUX_PANE` removed. User deny rules still apply. The built-in denies for credentials and pi's agent
  directory apply only when the sandbox is on. The `write` and `edit` tools still require paths in
  the worktree and refuse `.git` paths. A writer first admitted under the read-only profile gets a
  worktree on its first Resume with the sandbox off.
- `schedule_wakeup`, `monitor`, and `memory` stay in the user's session. A run's `bash` is foreground only.
- A trailing `?` makes a tool optional. Admission refuses a role that requires an unavailable tool.
  `explorer` and `reviewer` require `read`, `grep`, `find`, and `ls` and can also use `codemode`,
  `websearch`, and `webfetch`. Enable any missing readers with `"defaultTools": ["+grep", "+find", "+ls"]`
  in your Pi settings. `general-purpose` inherits its tools.
- The run is held to your deny rules and those of its own directory, in its project's trust, as
  admitted. A later change to its role, your settings or your tools never widens a queued or resumed run.
- Runs take `search.respectGitignore` at Admission and Resume. With the sandbox on, they use the
  orchestrator's default-secret switch and effective releases. Resume can only narrow the secret
  and release settings. Only the user can grant releases from the orchestrator's terminal.
  Contained runs also keep their own denies for `~/.gnupg`, `~/.config/gcloud`,
  `~/.azure`, `~/.kube`, `~/.docker/config.json`, `~/.netrc` and `~/Library/Keychains`, as well as the
  agent and server state.

Its model and thinking level are chosen independently: the call's, else the role's, else yours
(`inherit` takes yours). A level set nowhere is yours, so a role naming a model that does not reason
needs `thinkingLevel: off`. An unknown model, missing auth, a virtual router or a level the model does
not support is refused before the run starts, and the run's pi checks it got exactly that model and
level before its first request. The run loads the orchestrator's eligible extensions, including user
extensions and pi's MCP. Each generation opens its own MCP connections. Project MCP configuration
comes from the run's working directory and follows project trust. The admitted tool list limits
what the model can call. Bluclawd's sandbox, permissions, background-bash, memory, checkpoints,
remote, prompt-assist, and tmux-launch extensions stay in the user's session. The run supplies its
own shell, file tools, and deny checks. Pane runs load Bluclawd's pane extensions. A run uses your
agent directory and environment for model configuration and authentication. An API key supplied to
the orchestrator only through `--api-key` stays there.

A Report combines the run's last message with a footer from the runtime. bluclawd cuts the message so that it and
the footer fit in 8 KiB. The footer is never cut. The footer lists `Outcome`, `Process`,
`Checks` (commands and their exit statuses, or that none ran), workspace and change details, and paths
to the `Transcript` and full `Report`. The message is the run's own claim. Always recheck citations
before acting on findings.

The orchestrator uses these tools for its own runs.

- `subagent_status`: each open run's status (queued, running, stopping), task and elapsed time.
- `subagent_message({ to, content })`: information for a working run, which it gets at its next safe
  point. It continues no finished run.
- `subagent_stop`: cancels a run, a batch or chain by its ID, or `"all"`, queued or working.
  When `"all"` stops chains between steps and no runs are open, the reply lists those chain IDs.
  It also stops their nested runs, so `"all"` in the user's session stops the whole tree. It keeps
  their sessions, Reports, and worktrees and tells you if process cleanup is uncertain.
- `subagent_resume({ agent, task, model?, thinkingLevel? })`: continues a finished or stopped run in
  its saved session. The Resume runs in the background and its Report arrives as a notice on
  completion. The run keeps its role, and Admission narrows the tools to what its orchestrator can
  give now. The sandbox profile determines whether it uses its worktree or the orchestrator's
  checkout. Bluclawd can recreate an unchanged worktree from its baseline. If a Resume needs a
  changed worktree you removed, Admission refuses it and keeps the Reports and transcript available.
- `subagent_integrate({ agent, preview?, keep?, check?, halted? })`: takes the changes a completed run
  or chain (`chain_…`) made since its baseline or last Integration. It uses a three-way merge to apply
  them to your checkout and keep your edits. At your request, `halted: true` applies a halted chain as
  it stands. A conflict in a selected path stops Integration and lists the paths. If a write fails
  part-way, earlier changes stay applied. The error summarizes what was applied and what is left to
  apply. `keep` leaves paths you resolved yourself. `preview` applies nothing. Integration applies
  changes without staging or committing them. With filesystem protection on,
  Integration follows the orchestrator's write policy. In `read-only`, or if the profile or a deny
  blocks a selected path, the run's changes stay available for later Integration. If the run
  changed protected project paths (`.pi/`, `.agents/`, `.git/hooks`, `.git/config`, `.vscode/`,
  `.idea/`, `.claude/`, or `.mcp.json`), pi lists them and asks whether to integrate everything,
  integrate everything else, or integrate nothing. In print and JSON mode, Integration skips the
  protected paths and names them in its result. Skipped changes stay available for later Integration.
  An orchestrator run explicitly calls `subagent_integrate` to apply its own runs' changes to its
  worktree. The preview, writes, and validation follow the orchestrator run's policy.
  A protected path still needs a sandbox release if the file policy blocks it.
  The orchestrator run's Evidence includes the integrated changes. The user's
  checkout receives those changes when the user's session integrates the orchestrator run.

  Set `subagents.integrationCheck` to a non-empty shell command in `~/.pi/agent/settings.json`
  or a trusted project's `.pi/settings.json`. The trusted project value takes priority over the
  global value. An invalid value produces a warning and is ignored. Integration runs the configured
  check from the checkout root after applying changes, even when the orchestrator has no `bash` tool.
  An explicit `check` must be a non-empty shell command. It overrides the setting and requires an
  active `bash` tool. Checks use the orchestrator's Sandbox when enabled and time out after 10 minutes.
  The result names the command and its source (`call`, `project`, or `global`) and reports its exit
  status and output. Applied changes stay if the check fails.
- `subagent_models`: the models a run can use, with auth status and supported thinking levels.

Inside a run, its own `subagent_message` reaches `parent` (its orchestrator) or a sibling by name.

Open runs show in the panel below the status line, as in Claude Code's agent panel: a `main` row for
the orchestrator, then one row per run (name, role, model, status, elapsed time, latest progress). A
run that failed stays 30 s, and `x` dismisses it; one that finished or was stopped leaves `/tasks to see
subagents` for 30 s. Runs also show in `/tasks` with the finished runs of the session. ↓ on an empty
prompt moves into the panel, where `x` stops a run. Enter on a run, there or in `/tasks`, switches the
terminal to its pane, and ← comes back. A finished run resumes in a new pane for you to type its next
instruction in; leaving it without typing ends it with nothing done. A pane run asks for its
approvals there, and its panel row says `needs input` meanwhile; once its orchestrator has crashed and no
terminal shows its pane, an approval is blocked after 5 s, as on pi's RPC, unless the orchestrator's session is
reopened in another pane before then, in which case the run follows it there. An RPC run has no pane. Enter
shows its latest conversation and asks for an instruction, and Esc only looks. A working run takes the instruction at
its next safe point, a finished one resumes with it, and the orchestrator is told without starting its turn.

RPC runs relay approvals, menus, confirmations, and extension input and editor prompts to
the user's session. Each extension prompt shows its run path, for example `reviewer ← fixer ← you`.
For a confirmation shown there, **Yes** covers the same action and target across the entire tree
until a reload. A menu choice applies to the request that opened the menu. A pane run asks in its
own pane. If nobody can answer an approval prompt and no prior approval applies, the request is blocked.
An input or editor prompt closes when the run stops or the question expires. The relay removes its
request and reply files when the question ends.

A worktree with changes stays until you remove it with `/clean-workspace <name or run ID>`.
The command checks the whole subtree before removing any worktrees and asks before removing changed
nested worktrees. Removing a changed worktree prevents a Resume that needs it. Bluclawd can recreate
an unchanged worktree on Resume. Transcripts and Reports stay.

When an orchestrator run's generation ends, its working nested runs stop and keep their saved sessions and
worktrees. Its next Resume lists the stopped runs it can resume.

Quitting, starting a session with `/new`, switching with `/resume`, or forking stops the user's runs.
Their saved sessions and worktrees stay. During a graceful quit, pi waits for the runs to settle.
Navigating with `/tree` stops runs whose originating entries are no longer on the active branch.

A crash of the user's session leaves the tree working. After a reload or a crash, the reopened session takes its
open runs over: one still working is followed to its Report; one that had not started queues again, if
the session may still start it; one whose host ended with no Report is reported failed, with what
became of it uncertain, and is never started again. Its chains go on with their next steps. The daemon
keeps the runs it started in `run-slots.json`, so one started anew still counts them.

`/collaborate <session>[, <session>…]: <work>` links this session with others you name, for that work
only. Their models then send each other findings, questions and blockers with `collaborator_message`.
`/collaborate scope: <work>` changes the work, `/collaborate end` ends it, and `/collaborate` alone
shows it. Only you open one. Sessions never find each other. If pi crashes, reopening the same session
picks up its membership from the daemon. A daemon restart ends the Collaboration.

Runs started by an earlier bluclawd, each an interactive pi in a tmux pane of its own, are legacy
runs. One still open when its orchestrator's session is reopened is taken over and keeps working
until it is stopped (`subagent_stop`, `x`) or that session ends; it is never ended silently, and Enter
switches the terminal to it. Its transcript and Report stay readable, and Enter in `/tasks` shows its
conversation, but it is not resumed. A Resume or a message points at them instead, for a new run.

Custom roles are Markdown files in `~/.pi/agent/agents/` or a trusted project's `.pi/agents/`. Roles
are resolved from the run's own directory: an inline role, then the nearest trusted project's, then
yours, then the bundled one; a project's are searched up to its repository root. For example,
`.pi/agents/api-review.md`:

```markdown
---
name: api-review
description: Review explicitly supplied API handler files for defects.
tools: read, grep, find, ls
model: inherit
---
Review only the supplied targets. Cite path:line evidence.
```

The supported fields are `name`, `description`, `tools`, `disallowedTools`, `model`, `thinkingLevel`,
and `tokenBudget`. The obsolete `maxTurns` field is rejected with a remove-field diagnostic. The
body is the run's added instructions.
Explicit models use `provider/model`. Virtual routers and model aliases are unsupported.

The orchestrator can also pass an inline role.

`{ "agent": { "name": "schema-check", "description": "…", "instructions": "…" }, "task": "…" }`,
with optional `tools`, `disallowedTools`, `model`, and `thinkingLevel`. An inline role is validated like a saved
one, recorded with source `inline`, and never written to disk.

Each run has a name, unique among the open runs of the session: the call's `name`, or `<role>-<n>`.
A run's sessions, task, instructions, role as admitted and Reports live outside the repository under
`<getAgentDir()>/bluclawd/subagents/<parent-session>/<run>/`.

A run's usage is counted in its own session, however its generation ended. `/status` in the user's
session shows the whole tree's usage separately, and `/status` in a pane run shows its own subtree's
usage separately. The phone's status sheet shows the user's tree total too. Usage comes from
`background-usage-ledger.json` in the same directory. Each run session counts once across Reports
and Resumes. An orchestrator run's Report lists its usage and its subtree's usage separately.
Unpriced usage is labelled unknown.

**Evaluation.** `test/subagents-evaluation.test.ts` checks the grading of
`scripts/eval-subagents.ts`. A run is graded by the fixture's own tests and the final tree, never by what
the transcript claims, so a run with failing tests is incorrect however confident its report is, and a
helper written twice is a duplicate even when the tests pass.

## Permissions

pi asks nothing before a tool runs, and bluclawd keeps it that way. There are no
permission modes and no prompts. It adds one thing: **deny rules**. A tool call
that matches a `permissions.deny` rule is blocked, and the model is told which rule
blocked it:

```json
{
  "permissions": {
    "deny": ["Bash(rm -rf *)", "Bash(git push --force *)", "Read(~/.ssh/**)", "mcp__github__delete_*"]
  }
}
```

Rules come from `~/.pi/agent/settings.json` and the project's `.pi/settings.json`
(read only when the project is trusted); the two lists add up, so a project cannot
drop your global rules. `Bash(npm test *)` matches `npm test` with or without
arguments. A `*` stays within a path segment and `**` crosses path segments.
`Edit(...)` also covers `write`. `Read(...)` also covers `grep`, `find` and `ls`.
Both `Read(...)` and `Write(...)` cover `edit` because it reads and writes the file.
`//path` is absolute, `~/path` is relative to home, and other paths are relative to
the working directory. The syntax also supports `WebFetch(domain:x.com)`,
`WebSearch(...)`, `Subagent` or `Subagent(explorer)`, and MCP rules such as `mcp__server`,
`mcp__server__*`, `mcp__server__tool`, `Mcp(server:*)` or `Mcp(server:tool)`. The web rules apply
to bluclawd's own `websearch` and `webfetch` (each of a fetch's URLs is checked), and the MCP
rules to the tools of the servers pi connects. MCP is pi's own (`mcp.json`, `/mcp`), every MCP call
goes through `tool_call`, a `codemode` script's included, and bluclawd adds no MCP tools of its own.
Server and tool are matched the way pi names the tools, any character other than a letter, digit or
`_` turned into `_`, so `mcp__dev-radius__*` as written in `mcp.json` blocks `mcp__dev_radius__search`.
pi gives an over-long or colliding name a hash suffix. An exact-tool rule or a tool glob can miss
that tool. A server-level rule (`mcp__server`, `mcp__server__*`, `Mcp(server)`, `Mcp(server:*)`)
and a bare `Mcp` still block it, even once the spelled server name reaches 50 characters and the
shortened name loses the `__` after it; such a server rule then also blocks any server whose spelled
name shares those first 50 characters. A server glob (`mcp__*`, `Mcp(long-*)`) covers hashed names
only if its `*` comes after those first 50 characters; otherwise only a bare `Mcp` does. A server-level rule also covers that server's resources. Pi's
`list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource` with a `server` are
judged as `mcp__server__<that tool>`, and a list without `server`, which lists every server, is
blocked while a rule denies a whole server or names that listing tool, and the model is told to pass
`server`. A tool glob such as `mcp__github__delete_*` does not block it. `dir/**` covers
`dir` itself too. A bash rule also matches the command behind wrappers (`sudo`,
`timeout`, `nice`, `env`, `xargs`, `sh -c '…'`, `eval`, …), shell keywords,
quoting (`'rm'`, `\rm`), `/bin/…`, `$(…)`, and any part of a `&&`/`;`/`|` chain.
A file rule also blocks a bash command that names a matching path,
such as `cat ~/.ssh/id_rsa` or `cd secret && cat key`, except where the command only writes
it. An output redirect target is never read, so a `Read` rule lets `echo x >> .env`
and `echo x > .env` through, a `Write` rule only `>>`, and an `Edit` rule neither
(`echo x > .git/config` is an `Edit` rule's). With the sandbox off, `Read(**/.env*)`
and `Write(**/.env*)` block reads and truncation of `.env` and allow `>>`. With
[sandbox](#sandbox) filesystem protection on, a `Write` rule also blocks `>>`.
For this `Write` rule on Linux, use a literal path such as `Write(.env)`. `powershell` is
judged as bash, and a `grep` over a folder drops the lines it found in a denied
file. Deny rules
match text, not behavior. A command that builds the path or name at run time
(`$(printf rm)`, a variable set earlier, a glob like `~/.ss*`) is not caught.

The permissions matcher and the sandbox resolve file deny rules the same way.
`Read(/drafts/**)` covers the working directory's `drafts` folder. `Read(*.env)` covers
both `x.env` and `./x.env` in the working directory. At startup, bluclawd warns if a rule
starts with a single slash and its old absolute path exists. The warning shows the `//` spelling
for that path.

File deny rules and Integration's protected path check follow the working directory's
case sensitivity. They ignore case when detection is inconclusive. On a case-insensitive
filesystem, `Read(.env)` also blocks `cat .ENV`. Bash command rules match case exactly.

The footer shows pi's own `defaultProjectTrust` (`⏵⏵ always`, `⏸ ask` or
`✕ never`), and Alt+M cycles it, saving to global settings. It decides whether a
project's `.pi` settings and extensions load when no `/trust` decision was saved;
like `/settings`, the change applies to projects opened from then on.

These are deliberately not ported, because pi already has them: **bash mode** (pi's `!cmd`
runs a command and sends its output to the model, `!!cmd` runs it without
sending), **prompt stash** (↑/↓ on the prompt browse earlier prompts),
**MCP** (pi's own, with servers in `mcp.json`, managed with `/mcp`; deny
rules cover their tools and resources). **PDF input** is not ported either. It would mean reimplementing four
provider wire formats behind `before_provider_request`, a shared-type change
in pi's own `packages/ai` that the extension API cannot reach.

### Sandbox

The orchestrator's sandbox is off by default. While it is off, only your deny rules apply,
by matching the text of a tool call. With the sandbox on, the model's `bash` and `monitor`
commands run inside a private build of Anthropic's sandbox runtime. With filesystem protection
enabled, `write` and `edit` write through a helper in the runtime, and `grep` runs ripgrep there.
`read`, `ls`, and `find` check resolved paths, including symlink targets, against the policy
in pi's process. Path resolution can reveal that a file exists. Reading its contents requires
access under the policy. See [Sandbox settings](docs/sandbox-settings.md).
Run `/sandbox` for a menu, `/sandbox on` to enable, `/sandbox off` to disable, or
`/sandbox status` to inspect the current runtime. The on or off state is saved globally and applies
as soon as the agent is idle. Restart existing background jobs to apply it to them.
The command preserves your configured deny rules and allowed domains.

Configure the policy in `~/.pi/agent/settings.json`, since a project's settings cannot change it.
It is read when a session starts, so `/reload` after editing:

```json
{
  "sandbox": {
    "enabled": true,
    "network": { "allowedDomains": ["registry.npmjs.org", "github.com"] },
    "filesystem": { "allowWrite": ["~/.npm"], "denyRead": [], "denyWrite": [] }
  },
  "permissions": { "deny": ["Read(**/internal-notes.md)"] }
}
```

- Read denies come from `Read` rules and `filesystem.denyRead`.
- With filesystem protection enabled, sandboxed shells and file tools cannot read `auth.json` or
  `bluclawd/accounts.json` in pi's agent directory.
- The sandbox hides [default secrets](docs/sandbox-settings.md#default-secrets) such as project
  `.env` files and `~/.ssh` from the orchestrator's shell and file tools. Set global
  `sandbox.defaultSecrets: false` to turn off the optional file list. `write` and `edit`
  refuse writes to default secrets on both platforms. On Linux the shell's read denies also
  block writes to files matched at command start. A newly created match is protected from the
  next command. On macOS default secrets add only read denies to the shell. Sandboxed shells
  drop credential variables such as `GH_TOKEN` independently of the file list.
- Use `/sandbox allow ~/.config/gh`, `/sandbox allow env GH_TOKEN`, or `/sandbox allow .vscode`
  in the terminal to release one entry for the session. Add `--folder` to save it for the folder
  and its subfolders. Use `/sandbox status` to list releases. Use `/sandbox revoke` with the
  same target and scope to remove one.
  See [release settings](docs/sandbox-settings.md#releases).
- `/sandbox profile read-only|workspace|custom` saves a profile globally and applies it when the agent is idle.
  The default `workspace` profile writes the working directory, temp and `filesystem.allowWrite`.
  `read-only` writes session temp and refuses Integration. `custom` reads the project and system
  toolchain paths. It also reads and writes session temp and `sandbox.custom.write`, and reads
  `sandbox.custom.read`. See [profile settings](docs/sandbox-settings.md#profiles).
- Writes still follow `Edit` and `Write` deny rules. Under the sandbox a `Write` rule blocks `>>` too. On
  Linux a file a `Read` rule or `filesystem.denyRead` denies is not writable either, `>>` included.
- On Linux, an unsupported filesystem glob such as `Write(**/.env*)` makes the sandbox
  unavailable. `/sandbox status` names the pattern. Use a literal path such as `Write(.env)`.
- With filesystem protection on, bluclawd blocks shell and file tool writes to `.pi/`,
  `.agents/`, `.git/hooks`, `.git/config`, `.vscode/`, `.idea/`, `.claude/`, and `.mcp.json`
  in the working directory, including a run's worktree.
  These denies apply before the paths exist. Use `/sandbox allow` with the protected path itself
  or name it in the global `sandbox.filesystem.allowWrite` list. An entry for `.` or a file
  inside a protected directory leaves that deny in place.
- Release `.claude` as one directory, including settings, commands, and agents. The command
  refuses requests for `.claude/commands` or `.claude/agents` alone. Explicit denies still apply.
  The runtime's remaining mandatory write denies cover shell startup files, `.gitconfig`,
  `.gitmodules`, and `.ripgreprc`. See [Filesystem settings](docs/sandbox-settings.md#filesystem).
- `grep` and `find` respect `.gitignore` in both sandbox modes and in runs. Set
  `search.respectGitignore` to `false` in global settings to skip `.gitignore` rules.
  Both tools still use `.ignore`, and `find` also uses `.fdignore`.
  [File search settings](docs/sandbox-settings.md#file-search) apply independently of read and write access.
- `sandbox.filesystem.disabled: true` turns off the orchestrator's filesystem protection for
  shells and file tools. Network restrictions and user permission rules still apply.
  `/sandbox status` warns that filesystem protection is off for all tools.
- With filesystem protection on, no write reaches pi's agent directory, whatever
  `filesystem.allowWrite` says. A command cannot turn the sandbox off in its `settings.json`,
  add an extension or a skill there, or `pi install`.
  On Linux the sandbox does not start when a symlink on the way to it lies where commands may write
  (`~/.pi` linked into a dotfiles directory, with the session in `~`), since a command could swap
  the link. Replace the link with its directory, or set `PI_CODING_AGENT_DIR` to the real path.
- Pi writes background shell and monitor output under `~/.bluclawd-task-output`. With filesystem
  protection on, this directory stays read-only even if `filesystem.allowWrite` includes it. Use `cat`,
  `tail`, or pi's `read` to inspect a job's output. Jobs already running keep their output paths.
- Network: hosts in `network.allowedDomains`. For any other host, pi asks once per host and port
  per session, the one prompt bluclawd adds. Without a UI, the host is refused.
- Rule paths are anchored at the working directory. Use `filesystem.denyRead` for paths
  outside the project that need protection.
- Every other key of the sandbox runtime's config goes under `sandbox` as written, for example
  `credentials` to hide environment variables or `network.deniedDomains`. See
  [docs/sandbox-settings.md](docs/sandbox-settings.md). A key the runtime does not know counts
  as a malformed setting.
- bluclawd's own sockets, the daemon's and tmux's in `~/.pi/server` (or a private
  `PI_SERVER_DIR`, and the default one too), are never a way out of the sandbox, whatever
  `network.allowUnixSockets` or `network.allowAllUnixSockets` allows. On macOS a command cannot
  connect to them, nor read their directory unless `filesystem.disabled` is on. On Linux one
  socket path cannot be denied, and hiding the directory misses one made after a command
  started, so the sandbox does not start with `network.allowAllUnixSockets` there. On macOS,
  another pi install's private server sockets follow the configured Unix-socket rules. See
  [docs/sandbox-settings.md](docs/sandbox-settings.md#bluclawds-own-sockets).
- When the sandbox policy is valid but the runtime cannot start, pi refuses `bash`, `monitor`,
  `write`, `edit`, and `grep` and reports the reason. `read`, `ls`, and `find` still follow the
  configured filesystem policy. `bash` is also
  refused when bluclawd's background-bash extension is disabled, since pi's own `bash` does
  not run inside the sandbox. pi's `powershell` tool is blocked while it is on.
- If pi cannot read or parse global settings, bluclawd refuses the model's shell and file tools
  and names the file. With the sandbox on, malformed sandbox settings, unreadable or unparseable
  settings in a trusted project, and a malformed `permissions.deny` in either scope also stop
  these tools. Settings in an untrusted project are ignored. With the sandbox off, a malformed
  deny list only warns. Fix the file and run `/reload` to restore the tools.
- Outside the sandbox: commands you type with `!`, MCP servers and other extensions; `monitor`'s `ws` source
  (an in-process WebSocket that reads no files); and background jobs already running when you
  turn the sandbox on, until they are restarted. An app the model
  starts cannot read `.env` either; run it yourself with `!`.
- With the sandbox off, Bluclawd uses a best-effort process reaper for runs on macOS and Linux.
  It ends a Bash command's remaining descendants before returning its result. At generation end,
  it reaps the run's pi descendants, including MCP servers and extension helpers. Those helpers
  can stay up between commands. A detached process can escape cleanup if it leaves the process
  tree before the reaper sees it, for example by calling `setsid` and double-forking. If a process
  the reaper found survives `SIGKILL` or a process scan fails, the Report or Stop result says
  process cleanup is uncertain and Bluclawd keeps the worktree. A pane run waits briefly for its
  host to scan before exiting. If the wait expires, the Report says cleanup is uncertain. Stop can
  return once the host has ended. The daemon frees the slot when the host's process group is gone.
- With the sandbox on, when a command ends (it exits, is stopped, times out, or its session ends),
  its descendants end too, detached or double-forked ones included. On Linux the PID namespace
  guarantees it. On macOS Seatbelt does not limit process lifetime, so a best-effort reaper
  ([#29](https://github.com/christophesamueldhp/bluclawd/issues/29)) follows each command's processes by
  parent unique id, which survives reparenting to launchd, and by a cookie in their environment,
  then stops and kills them all. It does not catch a descendant that scrubs its environment and
  whose parent lived and exited between two scans (10 ms apart), for example a very fast double-fork. It
  reads the parent unique id through private SPI (`proc_pidinfo` flavor 17), which a macOS update
  could change. It is compiled when the sandbox starts, so without the Command Line Tools
  (`xcode-select --install`) commands run unreaped, and pi warns at session start. An escaped
  descendant keeps the sandbox's limits.
- A run admitted with the sandbox on uses its own sandbox for commands and file tools. Its commands write in its
  own temp directory and, for a run with an isolated worktree, in that worktree. The worktree's `.git`,
  the Git directory it shares and the run's own state (approvals, inbox, definition) stay protected. It reads nothing of
  `~/.pi/agent` but its worktree, nor what a `Read` rule denies, in the checkout or its copy in the worktree,
  nor the credentials that the sandbox protects (see above). If a denied file is tracked in Git,
  a run can still read its committed contents through Git's object store. Its commands see no
  environment variable with a word in its name that ends in `KEY`, `SECRET`, `TOKEN`, `CREDENTIAL`
  (or their plurals), `PASSWORD`, or `PASSWD`, or is `PASS` (`PGPASSWORD`, `NPM_TOKEN`,
  `npm_config_//host/:_authToken`) unless the orchestrator releases that name. Explicit denies and the forced
  `EXA_API_KEY` deny still apply.
  It opens no Unix socket, so it reaches neither the daemon nor tmux. A network host the policy leaves
  undecided requires approval. The settings above can narrow write access. Each command's processes
  are found however they left it, detached, double-forked, `setsid` and environment-scrubbed ones alike. They are
  stopped and killed before the command's result returns, and again before a stopped or ended run gives up its
  slot. A run whose processes cannot all be confirmed ended is reported failed. Each pi first tests this on a
  sandboxed probe process, and where the test fails, runs get no shell and a role naming `bash` is refused.
  - macOS: the run's own Seatbelt profile, which no process can leave, names its processes. It needs the
    Command Line Tools and relies on private SPI (`sandbox_check`).
  - Linux: each command runs in bubblewrap's PID namespaces, which no process can leave, so its processes are
    those under the bubblewrap that binds the run's temp directory. It needs srt's `apply-seccomp`, without
    which a command could hand work to a service over a Unix socket. A directory a rule denies reads as empty.
  - Not probed: a command handing work to a system service that runs it outside the sandbox (`launchctl`,
    `at`, `crontab`).

| Platform | Needs |
|---|---|
| macOS | Nothing (Seatbelt); the Command Line Tools for the process reaper |
| Linux, WSL2 | `bubblewrap`, `socat` and `ripgrep` (`apt install bubblewrap socat ripgrep`). On Ubuntu 24.04+, unprivileged user namespaces must be allowed by AppArmor. See [Anthropic's notes](https://code.claude.com/docs/en/sandboxing). The `apply-seccomp` binary bundled for x64 and arm64 blocks Unix sockets; without it, or with `network.allowAllUnixSockets`, the sandbox does not start |
| Windows | Not supported; run pi in WSL2 |
