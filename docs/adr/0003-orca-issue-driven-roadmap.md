# ADR-0003: Upstream Orca Issue-Driven Roadmap

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

To keep Workspace Hygiene focused on real multi-worktree pain points rather than speculative features, we audited verified public issues in `stablyai/orca` (as of 2026-12-30) against the 4-Question Scope Gate in [PRODUCT_SCOPE.md](../PRODUCT_SCOPE.md).

## Decision

Map upstream `stablyai/orca` issues into four explicit buckets:

### Adopted for `v0.3`
- **`stablyai/orca#86751` & `#92886` — Explainable Classification**: Add a concise 1-line human-readable reason per worktree card explaining why it was placed in `Reclaimable`, `Dirty Zombie`, `Ahead Branch`, or `Active`.
- **`stablyai/orca#27019` — Ghost Worktree Detection & Prune**: Parse `git worktree list --porcelain` to surface `prunable` ghost worktree entries and offer a one-click safe `git worktree prune` action with confirmation.
- **`stablyai/orca#92328` — Windows File-Handle Lock Resilience**: Add short backoff retry on Windows worktree removal failures caused by transient file locks, plus an actionable hint identifying likely lock holders (terminals, watchers, editors).
- **`stablyai/orca#54579` & `#86003` — Read-Only SQLite & Free-Disk Visibility**: Surface read-only size visibility for large Orca SQLite files (e.g., `agent-session-domain.db`, stale `agent-session-journal.db`) in the Storage tab and add an optional low-free-disk warning threshold. Strictly read-only: never mutate, vacuum, or delete live DB files.

### Adopted for `v0.4`
- **`stablyai/orca#94166` — Local Squash-Merge Heuristic & Pin/Protect List**: Add a zero-network local heuristic to detect likely squash-merged branches and a user-managed pin/protect ignore list for long-lived workspaces.

### Reinforced Safety Baseline (Always On)
- **`stablyai/orca#58631` & `#95067` — Live Worker Lock & Unmerged Branch Safety**: Maintain strict Worker-side locks for active/dispatched workers and preserve unmerged branches by default.

### Explicitly Excluded (Left to Orca Core or Out of Scope)
- **`#42909`, `#55442`**: Unattended scheduled auto-deletion and `orca.yaml` rule engines.
- **`#54579` (write side)**: Live SQLite compaction, `VACUUM`, or database deletion operations.
- **`#47183`, `#63190`, `#48303`, `#52452`**: Bulk Bot/Agent chat session cleanup.
- **`#19673`, `#28144`, `#95026`**: Native workspace archiving and Orca sidebar tree mutation.
- **`#13846`, `#2654`**: Disabling Orca's automatic worktree creation.
- **Other permanent exclusions**: Heavy Git GUI features, LLM dependencies, and remote SSH disk probing.

## Consequences

- **Positive**: Every upcoming release addresses verified user friction while preserving our zero-token, read-only, foreground safety boundary.
- **Trade-offs**: Requests falling into the excluded list will be declined with a link to this ADR and the corresponding upstream `stablyai/orca` issue.

## Scope Gate Check

- [x] Zero-token & zero external network
- [x] Zero silent deletion (foreground human confirmation)
- [x] Public Orca CLI/API & read-only local diagnostics only
- [x] Fits 320-480px sidebar & lightness budget
