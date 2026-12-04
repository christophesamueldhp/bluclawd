# The user may message a run directly

**Revised 2026-12-04:** "A run now asks the user for approval in its own session" holds only for pane runs. Under ADR-0013, a pane run shows approval prompts in its own pane. Under ADR-0015, an RPC run relays approval requests to the user's session.

Superseded in part by ADR-0006. A run now asks the user for approval in its own session.

ADR-0003 had children talk only to the orchestrator. The user can now open a run's transcript and type to it. A running run takes the message at its next safe point, and a closed one resumes as its next generation. The orchestrator is told each time, so it still owns decomposition and final verification. A run still never asks the user for approval; what would need it is denied and reported to the orchestrator, as before.

Decided 2026-11-04, while specifying the subagent panel and the orchestrator's waiting.

## Considered options

- **Read-only transcripts, as in Codex v2**: rejected. The user asked to steer runs without going through the orchestrator, as Claude Code and Codex v1 allow.
