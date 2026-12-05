# Welcome and help

Bluclawd shows its name, pi version, model, and working directory at startup. The `/help` command shows input shortcuts and grouped commands.

## Sub-features

- `welcome` shows the expected app, version, model, and directory.
- `help` shows the input guide and commands.

## How to get to it (user POV)

- Start pi with the Bluclawd package to see the welcome header.
- Enter `/help` at the pi prompt, either by typing it or by selecting the matching slash completion.

## Driving it with tmux

Preconditions:

- Launch passed doctor with the default settings.

- **See the welcome header.** Run `"$verify" capture "$run" > "$proof/welcome.txt"`. Check for `bluclawd v` with the version printed by doctor, `faux-1`, and the run's work dir.
- **Run help.** Run `"$verify" text "$run" /help`, then `"$verify" key "$run" Enter`. Run `"$verify" wait "$run" '— help'` and `"$verify" capture "$run" > "$proof/help.txt"`. The heading shows the same pi version above `Input`, the agent-view shortcut, and the command list.
- **Select help from slash completion.** In a fresh run, type `/hel` with `"$verify" text "$run" /hel`. Run `"$verify" wait "$run" 'Show help and available commands'`. Run `"$verify" key "$run" Tab` and `"$verify" capture "$run" > "$proof/help-completed.txt"`. The editor shows `/help`. Run `"$verify" key "$run" Enter`, wait for `— help`, and save `"$verify" capture "$run" > "$proof/help-from-completion.txt"`.

## Gotchas

- `quietStartup: true` hides the welcome header. The default verification settings show it.
- `/help` labels its page `pi v<version> — help`. The welcome header prints `bluclawd v<version>`.
