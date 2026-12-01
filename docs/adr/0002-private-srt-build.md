# srt is a reproducible private build carried in the repository

bluclawd uses a private srt build to pass the requesting command's ID to the network ask callback (#26), keep Unix sockets in `network.denyUnixSockets` denied on macOS (#325), and release named mandatory write denies (#24). `scripts/build-private-sandbox-runtime.ts` builds `vendor/sandbox-runtime/anthropic-ai-sandbox-runtime-0.0.81-bluclawd.6.tgz` from the official `0.0.81` archive and source commit `c40cf14`. `provenance.json` records the builder's hash as `builderSha256`.

Builds up to `0.0.81-bluclawd.2` also carried Mach-lookup denial. Its only consumer was the historical isolated-execution policy, removed in #47, so `0.0.81-bluclawd.3` dropped it (#67). `0.0.81-bluclawd.4` changes `sandbox-config` and `macos-sandbox-utils` again, for the Unix-socket deny only.

In `0.0.81-bluclawd.5`, `mandatory-write-deny-releases.patch` replaces `filesystem.allowGitConfig` with `filesystem.releaseMandatoryWriteDenies`. Seatbelt, bubblewrap, and the Linux violation monitor use the same list of releases. The builder now also accepts compiled changes from `linux-sandbox-utils` and `sandbox-utils`. Apply the new patch after `harness.patch`, `command-id-ask.patch`, and `unix-socket-deny.patch`.

bluclawd derives the runtime list from protected path releases and exact global `filesystem.allowWrite` entries. It maps a release for `.claude/` to both `.claude/commands` and `.claude/agents` in the runtime. The runtime's other mandatory write denies have no release. See [ADR-0016](0016-the-sandbox-confines-file-tools.md) and [Filesystem settings](../sandbox-settings.md#filesystem).

In `0.0.81-bluclawd.6`, `shell-path.patch` makes Seatbelt and bubblewrap use an absolute shell path directly after checking that it points to an executable file. Under load, the one-second `which` timeout could stop confined tools even when `/bin/sh` or `/bin/bash` was available. Bare shell names still use `which`. Apply this patch fifth, after `mandatory-write-deny-releases.patch`.

The builder accepts only a pinned toolchain: Node 22.23.4 and npm 10.9.9 by hash, plus bun 1.4.2. It verifies:
- the official archive's integrity;
- that the unpatched source build matches the published `dist` byte for byte;
- that the only runtime change is in the approved modules;
- that official and patched broad test runs were recorded.

The artifact, toolchain, verification results and hashes for all five patches are recorded in `provenance.json`.

## Considered options

- **A private registry**: adds credentials and infrastructure for a single consumer.
- **A local source link or postinstall patch**: not portable, and it edits installed modules.

## Consequences

- Every new patch repeats the whole pipeline. The steps are recorded on #26, and the full original plan is in git history at `bd01d4b:docs/superpowers/plans/2026-10-26-private-sandbox-runtime.md`. The broad test runs need `rg` and a working `python3` on the scrubbed `PATH`, and a TMPDIR short enough for macOS's 104-byte Unix socket paths. Upstream's `symlink-boundary.test.ts` deletes the shared `/tmp/claude` directory, so the `0.0.81-bluclawd.6` broad runs left it out on both sides.
- The build is bluclawd-specific, not an Anthropic release. `BLUCLAWD-NOTICE.txt` in the package says so.
