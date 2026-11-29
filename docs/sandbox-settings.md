# Sandbox settings

Every key of Anthropic's sandbox runtime (`srt`, `@anthropic-ai/sandbox-runtime` 0.0.81) that a
JSON file can hold, and how to set it for bluclawd. The README's
[Sandbox](../README.md#sandbox) section covers what the sandbox is for; `srt`'s own README
(`node_modules/@anthropic-ai/sandbox-runtime/README.md`) has the full detail of each key.

## Where settings go

Sandbox settings go under `sandbox` in `~/.pi/agent/settings.json`. A project's `.pi/settings.json`
cannot change them. Runtime keys keep their names under
`sandbox`. For example, `srt`'s `network.deniedDomains` is `sandbox.network.deniedDomains`.

```json
{
  "sandbox": {
    "enabled": true,
    "network": { "allowedDomains": ["github.com"], "deniedDomains": ["*:22"] },
    "filesystem": { "denyRead": ["private"], "allowRead": ["private/README.md"] },
    "credentials": { "envVars": [{ "name": "OPENAI_API_KEY", "mode": "deny" }] }
  },
  "permissions": { "deny": ["Read(**/internal-notes.md)"] }
}
```

What bluclawd adds before it hands the config to `srt`:

| Key | bluclawd's part |
|---|---|
| `enabled` | bluclawd's own switch; not sent to `srt` |
| `profile`, `custom` | bluclawd's [profile settings](#profiles) |
| `defaultSecrets` | Enables the [default secret file list](#default-secrets) when omitted or true |
| `network.allowedDomains` | Sent as written |
| `network.deniedDomains` | Empty when unset, because `srt` requires the key |
| `network.denyUnixSockets` | Plus bluclawd's server directories ([below](#bluclawds-own-sockets)) |
| `credentials.files` | Plus bluclawd's server directories, pi's `auth.json`, and `bluclawd/accounts.json`, as `deny` |
| `credentials.envVars` | Denies credential variables by name in sandboxed shells and always denies `EXA_API_KEY` |
| `filesystem.denyRead` | Plus every `Read(<path>)` deny rule |
| `filesystem.denyWrite` | Plus every `Edit(<path>)` and `Write(<path>)` deny rule, protected project paths, and pi's agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR`) by every spelling through its symlinks. `allowWrite` cannot reopen the agent directory. On Linux a symlink on the way that lies in a writable path can still be swapped |
| `filesystem.allowWrite` | Extra writable paths in the `workspace` profile |
| `filesystem.releaseMandatoryWriteDenies` | Derived from protected path releases and exact global `allowWrite` entries |
| Everything else | Sent as written |

`network.allowedDomains`, `network.denyUnixSockets` and the three `filesystem` lists take strings
only. bluclawd turns the `filesystem` lists' paths absolute. `~/x` is under home,
a relative path is under the working directory, and a trailing `/` is dropped. `srt`'s `{ "path": …, "literal": true }`
form works in `filesystem.allowRead`, but not in these lists. Paths in other keys, such as
`allowRead` and `credentials.files`, reach `srt` as written. `srt` expands `~` and resolves a
relative path against pi's own working directory.

### Commands

- `/sandbox`: open a status/on/off menu, or show status when there is no UI.
- `/sandbox on` or `/sandbox off`: save `sandbox.enabled` globally, preserving all other
  settings, and apply it after the agent is idle. Restart existing background jobs; their
  sandbox mode does not change. Other running pi instances pick it up on reload or restart.
- `/sandbox profile read-only|workspace|custom` saves `sandbox.profile` globally after the agent is idle.
  If the sandbox is on, the new profile applies to subsequent tool calls. `/sandbox on` uses the last
  profile you chose and defaults to `workspace`.
- `/sandbox status`: show the runtime state, startup failures, and releases in effect.

Configure domains, filesystem rules and credentials in `settings.json`. The sandbox applies the built-in
protections even with empty lists. Unreadable
or malformed global settings are not overwritten. If activation fails, the setting stays on.
With a valid policy and an unavailable runtime, pi refuses `bash`, `monitor`, `grep`, `write`,
and `edit` and reports the reason. `read`, `ls`, and `find` can still run because they check
resolved paths, including symlink targets, in pi's own process.
`ls` and `find` omit unreadable entries. Pi may still learn that a path exists while resolving it.

Subagent runs always use their own sandbox. The run's definition records the orchestrator's
default-secret switch and effective releases at admission. The run's write limits remain its
worktree and private temp directory. A run has no `/sandbox` command and cannot change its definition.
Run `grep` uses `rg` from `PATH` because the run cannot read pi's private tool directory.

### File search

`grep` and `find` skip files and directories matched by `.gitignore` by default, with the
sandbox on or off. Set `search.respectGitignore` to `false` in `~/.pi/agent/settings.json`,
then run `/reload` to search ignored paths.

```json
{
  "search": { "respectGitignore": false }
}
```

Only global settings control this option. Runs keep the orchestrator's setting from admission
when they resume. Ignored files are still available to `read`, `edit`, and `write` under the
usual file policy. `grep` uses ripgrep from pi's tool directory or `PATH`.

### Profiles

| Profile | Writable paths | Readable paths |
|---|---|---|
| `workspace` | Working directory, temp and `filesystem.allowWrite` | Governed by the configured read rules |
| `read-only` | Session temp | Governed by the configured read rules |
| `custom` | Session temp and `sandbox.custom.write` | Working directory, writable directories, `sandbox.custom.read` and system toolchain paths |

For example, choose `custom` and add these keys to the global `sandbox` object.

```json
{
  "profile": "custom",
  "custom": { "read": ["~/reference"], "write": ["./output"] }
}
```

Custom paths are directories. Relative paths start at the working directory, and `~/` starts at
your home directory. List the real path for a directory reached through a symlink. Use `custom.read`
for directories that should stay read-only. Add `.` to
`custom.write` to make the project writable. The custom read list replaces `filesystem.allowRead`
in this profile. Custom keeps system toolchain paths readable on macOS and Linux. Add a toolchain
installed elsewhere to `custom.read`. If Git's global config is outside the profile, Git skips it.

Filesystem denies still apply. With filesystem protection enabled, Integration follows the
orchestrator's write policy. In `read-only` the run's changes wait for a later Integration.

### When a change applies

- `/reload`, or a new session: the file and network lists, `credentials` deny entries, and most
  other keys.
- Only after quitting pi and starting it again: the keys `srt` reads when its proxy starts.
  These are `tlsTerminate`, `mitmProxy`, `parentProxy`, `httpProxyPort`, `socksProxyPort` and the
  request-filter keys `allowPlaintextHeaderSet`, `stripResponseHeaders`, `refuseOpaqueTunnels`,
  `requireHostMatch` and `ambiguousRequestTarget`. bluclawd keeps the sandbox running across
  `/new`, `/resume`, `/fork` and `/reload`. If in doubt, quit and restart.

### A wrong setting

`srt`'s schema checks the whole config at every session start. A value it refuses, or a key it
does not know, such as `credential` instead of `credentials`, leaves the sandbox
unavailable. Pi names the key and refuses the model's shell and file tools. It also refuses these
tools if the settings or deny lists needed to build the policy cannot be read.

### Releases

Use `/sandbox allow <path>` in the terminal to release one protected project path or one default
secret path. Use the path named by the refusal. For example, `/sandbox allow ~/.config/gh` opens
the GitHub CLI configuration directory. Use `/sandbox allow env GH_TOKEN` to pass that variable
to sandboxed commands. Pi's saved credentials, bluclawd's saved accounts, and `EXA_API_KEY` stay
blocked. Network rules, explicit denies, and the profile's read and write limits still apply.

The release lasts for the current session by default. Add `--folder` to save it in the global
`sandbox.releases` settings under the current folder's real path. That scope covers the folder
and its subfolders. Project settings cannot grant releases.

Use `/sandbox revoke <path>` or `/sandbox revoke env GH_TOKEN` to remove a session release.
Add `--folder` to remove the nearest matching folder release. Changes apply when the agent is
idle, starting with the next command. Existing background jobs keep the policy they started with.

## Network

All traffic goes through `srt`'s proxy. A host in neither list makes pi ask once per host and
port per session. Without a UI, the host is refused.

| Key | Value | What it does |
|---|---|---|
| `allowedDomains` | `string[]` | Hosts reachable without asking: `github.com`, `*.npmjs.org`, `api.example.com:443`. IPv6 in brackets: `[::1]:3000` |
| `deniedDomains` | `string[]` | Always refused, checked first. `"*"` refuses everything else, `"*:22"` refuses port 22 |
| `deniedDomainReasons` | `{entry: reason}` | What the model is told when that `deniedDomains` entry refuses: `{"*:22": "SSH is blocked; use an https remote"}` |
| `strictAllowlist` | boolean | A host outside `allowedDomains` is refused without asking, and pi's network dialog never opens |
| `deniedResolvedAddresses` | `string[]` | IPs/CIDRs an allowed hostname must not resolve to, for example private ranges `["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]`. Loopback, link-local, cloud metadata and this machine's own addresses are refused already |
| `allowLocalBinding` | boolean | macOS: commands may listen on and reach local ports directly, as dev servers need. Linux: ignored, the sandbox has its own loopback |
| `allowUnixSockets` | `string[]` | macOS: Unix sockets allowed, for example `["/var/run/docker.sock"]`. Linux: ignored |
| `denyUnixSockets` | `string[]` | macOS: directories whose Unix sockets stay refused over `allowUnixSockets` and `allowAllUnixSockets`. Linux: ignored. A key of bluclawd's private `srt` build |
| `allowMachLookup` | `string[]` | macOS: extra XPC/Mach services, trailing `*` allowed, for example `["2BUA8C4S2C.com.1password.*"]` for the 1Password CLI |
| `httpProxyPort`, `socksProxyPort` | number | Use your own proxy on this port instead of `srt`'s. That proxy does the filtering, so pi's dialog no longer applies |
| `parentProxy` | `{ http?, https?, noProxy? }` | Send outbound traffic through a corporate proxy. Without it, `srt` uses its own `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` |
| `mitmProxy` | `{ socketPath, domains }` | Route these domains through a proxy on that Unix socket; the allow/deny lists still apply |

### bluclawd's own sockets

bluclawd's own sockets are never a way out of the sandbox, whatever the Unix-socket keys allow.
The daemon's `server.sock` and tmux's
`tmux.sock` live in the server directory, `~/.pi/server` or `$PI_SERVER_DIR`. bluclawd always
adds that directory and the default one, by real path, to `denyUnixSockets` and to the denied
`credentials.files`; no setting removes them. On macOS a command cannot connect to either socket,
even with `allowAllUnixSockets` or an `allowUnixSockets` entry above the directory, such as `~`
or `~/.pi`. It also cannot read the directory, whatever `allowRead` names. On Linux one socket path
cannot be denied, and hiding the directory holds only for one that exists when a command starts.
A command run on Linux before the daemon made its directory, which the daemon does on the first `←`,
could list it, read it and connect to both sockets. So on Linux the sandbox does not start with
`allowAllUnixSockets`, and its filter refuses every Unix socket. A command cannot list or read a
directory that exists when it starts; one made, or removed and made again, while it runs stays
readable to it.

`filesystem.disabled: true` turns off filesystem protection for shells and file tools, including
those for the server directories, credential files, protected project paths, and background job
output. Pi uses its own file tools in this mode and user permission rules still apply.
`/sandbox status` warns that filesystem protection is off for all tools. The socket deny still holds on
macOS, where it is a network rule, and on Linux, where every Unix socket is refused.

Sockets bluclawd does not own, such as your tmux or Docker, follow these keys as written. ADR-0012 records why.

### TLS termination (experimental)

`tlsTerminate` makes `srt` decrypt HTTPS so it can inspect requests, and is required for
credential masking. Commands are given a trust bundle with `srt`'s CA in it.

| Key | Value | What it does |
|---|---|---|
| `tlsTerminate.caCertPath`, `caKeyPath` | path | Your own CA, both or neither. Without them a CA is made per session |
| `tlsTerminate.excludeDomains` | `string[]` | Not decrypted: hosts using client certificates (mTLS) or certificate pinning. Masked credentials are not injected there |
| `tlsTerminate.extraCaCertPaths` | `string[]` | Extra CA certificates for the trust bundle, for example an internal root |
| `tlsTerminate.maxTunnels` | 1–65536 | Tunnels decrypted at once (default 256) |
| `tlsTerminate.handshakeTimeoutMs` | 100–600000 | Handshake deadline (default 10000) |

`{ "tlsTerminate": {} }` turns it on with defaults. Go programs such as `gh`, `gcloud`, `terraform`
and `kubectl` may also need `enableWeakerNetworkIsolation` on macOS, described below.

The request-filtering keys are valid only with a `filterRequest` callback. That callback is library
code, not JSON, so these keys do nothing from settings. They are `allowPlaintextHeaderSet`,
`stripResponseHeaders`, `refuseOpaqueTunnels`, `requireHostMatch` and `ambiguousRequestTarget`
(`"refuse"`, `"asSpelled"`, `"normalize"`).

## Filesystem

| Key | Value | What it does |
|---|---|---|
| `denyRead` | paths | Not readable (plus `Read` deny rules). On Linux a denied file is not writable either |
| `allowRead` | paths | Readable again inside a `denyRead` area. For example, deny `private` and allow `private/README.md` |
| `allowWrite` | paths | Extra writable paths in the `workspace` profile |
| `denyWrite` | paths | Not writable even inside `allowWrite`; wins over `allowWrite` |

Paths take globs: `*`, `**`, `?`, `[abc]`. On Linux, `allowWrite` and `denyWrite` take literal
paths and accept a trailing `/**` for a directory and its contents. A read glob needs a literal
directory below the filesystem root, so `/**/*.pem` is unsupported. If the runtime reports an
unsupported pattern, `/sandbox status` names it and bluclawd refuses `bash` and `monitor`.
Run shells also refuse to start. Replace the pattern with a literal path and run `/reload`.

A leading `/` in `allowWrite`, `denyRead`, or `denyWrite` names an absolute path.
File deny rules in `permissions.deny` follow the [permissions syntax](../README.md#permissions).

bluclawd protects `.pi/`, `.agents/`, `.git/hooks`, `.git/config`, `.vscode/`, `.idea/`,
`.claude/` and `.mcp.json` in the working directory before those paths exist. A run's shell
uses its worktree as the working directory. Use `/sandbox allow .vscode` to release that path
for the shell and file tools. You can also name a protected path exactly in the global
`allowWrite` list to release it. An entry
for `.` or a file within a protected directory leaves that protection in place. Use `.claude`
to release the whole directory, including settings, commands and agents. Entries for
`.claude/commands` or `.claude/agents` alone leave the parent directory protected.

Remove the old `allowGitConfig` key from existing settings. To release `.git/config`,
run `/sandbox allow .git/config` or add it to `allowWrite`. The private runtime's
`releaseMandatoryWriteDenies` list is derived by bluclawd and also applies to matching names
below the working directory. The profile's writable directories, explicit write denies and the
run shell's Git protections still apply. The runtime always denies writes to shell startup files
such as `.bashrc`, `.zshrc` and `.profile`, as well as `.gitconfig`, `.gitmodules` and `.ripgreprc`.

## Credentials

Keep secrets out of what the model's commands can see. Only the entries listed are affected.

```json
"credentials": {
  "envVars": [
    { "name": "OPENAI_API_KEY", "mode": "deny" },
    { "name": "GITHUB_TOKEN", "mode": "mask", "injectHosts": ["api.github.com"] }
  ],
  "files": [{ "path": "~/.config/gh/hosts.yml", "mode": "deny" }]
}
```

- `mode: "deny"`: the command does not see the variable, or cannot read the file.
- `mode: "mask"`: the command sees a placeholder. On the way out to `injectHosts`, every host in
  `allowedDomains` by default, `srt`'s proxy swaps in the real value, so a tool can use a key the
  model never sees. It needs `network.tlsTerminate`, and every `injectHosts` entry must be covered by
  `allowedDomains`. Files are masked on Linux only; macOS and Windows deny a masked file instead.

| Key in an entry | Value | What it does |
|---|---|---|
| `name` (envVars) / `path` (files) | string | The variable, or the file or directory. `path` takes `~` and globs, not the `literal` form |
| `mode` | `"deny"`, `"mask"` | As above |
| `injectHosts` | `string[]` | Where the real value may go (mask only) |
| `extract` | regex | Mask only capture group 1 of each match and keep the rest, for example `"API_KEY=(\\S+)"` (mask only) |
| `decode` | `"jwt"` | Find JWTs and mask them as JWTs, so tools that parse the token keep working (mask only) |
| `maskClaims` | `string[]` | With `decode`: mask only these claims of the token (mask only) |
| `maskDuplicates` | boolean | Also mask the same value where `extract` does not reach, for example in a comment (mask only) |
| `onExtractNoMatch` | `"warn"`, `"deny"`, `"error"` | When `extract`/`decode` finds nothing: warn and leave it readable (default), deny it, or refuse to run (mask only) |

Other keys of `credentials`:

| Key | Value | What it does |
|---|---|---|
| `allowPlaintextInject` | boolean | Inject masked values over plain HTTP too. For test setups only |
| `awsPairs` | `[{ accessKeyIdVar, secretAccessKeyVar, sessionTokenVar? }]` | Masked AWS keys with non-standard names, so the proxy can re-sign requests. `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN` pair on their own |
| `sigv4` | `{ streaming?, presigned?, sigv4a? }`, each `"deny"` or `"passthrough"` | AWS requests the proxy cannot re-sign (default `"deny"`) |

### Default secrets

With filesystem protection on, the orchestrator's shell and file tools hide `.env*`, `*.pem`
and `*.key` in the project, plus `~/.ssh`, `~/.aws`, `~/.config/gh` and `~/.npmrc`.
`.env.example`, `.env.sample` and `.env.template` are exempt. `ls` and `find` can show
secret filenames. `write` and `edit` refuse those paths on both platforms.

On macOS the shell gets read denies for default secrets, and writes follow the sandbox's other
filesystem rules. On Linux the runtime also prevents writing files protected by a read deny.
The project list is expanded when each Linux command starts. A matching file created during a
command is protected starting with the next command.

Set global `sandbox.defaultSecrets: false` to turn off the optional file list. Pi's `auth.json`
and `bluclawd/accounts.json` stay denied while filesystem protection is on. A sandboxed shell
also drops credential variables such as `GH_TOKEN`, `NPM_TOKEN` and `PGPASSWORD`.

## Other

| Key | Value | What it does |
|---|---|---|
| `ignoreViolations` | `{ "<command pattern>": [paths] }` | Leave these out of the `<sandbox_violations>` report; `"*"` matches every command. Access is still refused |
| `git.safeDirectories` | `string[]` | Directories git treats as `safe.directory` inside the sandbox; grants no writes |
| `allowPty` | boolean | macOS: commands may open a pseudo-terminal |
| `mandatoryDenySearchDepth` | 1–10 | Linux: how deep under the working directory the always-protected names are looked for (default 3) |
| `ripgrep` | `{ command, args?, argv0? }` | Linux: how `srt` runs ripgrep (default `{ "command": "rg" }`) |
| `bwrapPath`, `socatPath` | absolute path | Linux: these binaries instead of the ones on `PATH` |
| `seccomp` | `{ applyPath?, argv0? }` | Linux: a different `apply-seccomp` binary. Without a working one the sandbox does not start |
| `javaAgentJarPath` | absolute path | The JVM proxy agent, only for a repackaged `srt` |
| `windows` | object | Native Windows only, which bluclawd does not run on |

## Keys that weaken the sandbox

Each of these reopens something the sandbox otherwise closes. Turn one on only for a reason.

| Key | What it gives up |
|---|---|
| `filesystem.disabled: true` | Every shell filesystem rule, including the deny rules' paths, `credentials.files`, the read deny on [bluclawd's server directories](#bluclawds-own-sockets), and write protection for pi's agent directory, protected project paths, and background job output |
| `network.allowAllUnixSockets: true` | All Unix sockets, except [bluclawd's own](#bluclawds-own-sockets). A Docker socket gives full control of the machine. On Linux the sandbox does not start with it |
| `allowAppleEvents: true` | macOS: commands can launch other apps with `open` and script them; those apps run outside the sandbox |
| `enableWeakerNetworkIsolation: true` | macOS: access to `com.apple.trustd.agent`, a possible way to send data out |
| `enableWeakerNestedSandbox: true` | A weaker sandbox, for running inside Docker |
| `allowNestedUserNamespaces: true` | Linux: commands can create their own user namespaces; `denyWrite` and the always-protected names no longer hold against them |
| `network.httpProxyPort`, `socksProxyPort` | Network filtering moves to your proxy |
