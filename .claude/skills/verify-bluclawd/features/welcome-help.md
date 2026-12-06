# Welcome and help

Bluclawd shows its name, pi version, model, provider, and working directory at startup. The `/help` command shows input shortcuts and grouped commands.

## Sub-features

- `welcome` shows the expected app, version, model, provider, and directory.
- `help` shows the input guide and commands.

## How to get to it (user POV)

- Start pi with the Bluclawd package to see the welcome header.
- Enter `/help` at the pi prompt, either by typing it or by selecting the matching slash completion.

## Driving it with tmux

Preconditions:

- Launch passed doctor with the default settings.

- **See the welcome header.** Run `"$verify" capture "$run" > "$proof/welcome.txt"`. Check for `bluclawd v` with the version printed by doctor, `faux-1 · faux`, and the full path of `$run/w`, which is not shortened to `~` because the run has its own home.
- **Run help.** Run `"$verify" text "$run" /help`, then `"$verify" key "$run" Enter`. Run `"$verify" wait "$run" '— help'` and `"$verify" capture "$run" > "$proof/help.txt"`. The heading shows the same pi version above `Input`, the agent-view shortcut `← ←` with `agent view: background sessions (on an empty prompt)`, and the command list.
- **Select help from slash completion.** In a fresh run, type `/hel` with `"$verify" text "$run" /hel`. Run `"$verify" wait "$run" 'Show help and available commands'`. Run `"$verify" key "$run" Tab` and `"$verify" capture "$run" > "$proof/help-completed.txt"`. The editor shows `/help`, and the help page has not opened yet. Pi adds a trailing space, which the capture trims. Run `"$verify" key "$run" Enter`, wait for `— help`, and save `"$verify" capture "$run" > "$proof/help-from-completion.txt"`.

## Gotchas

- `quietStartup: true` hides the welcome header. The value `"header"` and the default `false` keep it. The default verification settings show it.
- `/help` labels its page `pi v<version> — help`. The welcome header prints `bluclawd v<version>`.
