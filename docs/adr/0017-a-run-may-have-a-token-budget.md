# A run may have a token budget

On 2026-12-04, the user approved an optional soft token budget per Generation. This supersedes the rejection of token quotas in [ADR-0003](0003-subagents-share-the-live-checkout.md).

A role or a subagent call can set `tokenBudget` to a positive integer. A call can give each Batch member and each Chain step its own budget. The smaller of the role and call settings applies when both are present. The budget is unlimited when both are absent.

The first message states the budget. The count uses the same reported token total as Attribution, including input, output, cache reads and cache writes. It includes turns the user types. A Forked run's copied transcript and a Resume's previous Generations are outside the count. Each new Generation gets the full budget.

The run finishes the turn that reaches the limit, then gets one instruction to write its Report without tools. The stored Report opens with `Budget reached: N of M tokens`. `N` includes the final Report turn. When the run stores that Report, its record flags the budget outcome and uses the ordinary Report status. When pi settles and exits normally without storing a Report, the run ends with the missing Report outcome. A crash during the final turn follows the usual crash handling.
