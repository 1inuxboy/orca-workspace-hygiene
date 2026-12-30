# ADR-0003: Upstream Orca Issue-Driven Roadmap

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

To keep Workspace Hygiene focused on real multi-worktree pain points rather than speculative features, we audited verified public issues in `stablyai/orca` (as of 2026-12-30) against the 4-Question Scope Gate in [PRODUCT_SCOPE.md](../PRODUCT_SCOPE.md).

## Decision

Map upstream `stablyai/orca` issues into four explicit buckets:

### Shipped in `v0.3.0`
- [x] **`stablyai/orca#86751` & `#92886` — Explainable Classification** (`v0.3.0`): Added deterministic 1-line human-readable reasons (`src/explain.ts`) per worktree card explaining why it was placed in `Reclaimable`, `Dirty Zombie`, `Ahead Branch`, `Active`, `Main Root`, or `Remote`.
- [x] **`stablyai/orca#27019` — Ghost Worktree Detection & Prune** (`v0.3.0`): Parses `git worktree list --porcelain` (read-only) to surface `prunable` ghost worktree entries and offers a compact expandable bar with two-step confirmed `git worktree prune`.
- [x] **`stablyai/orca#92328` — Windows File-Handle Lock Resilience** (`v0.3.0`): Added controlled backoff retry on transient local worktree removal lock errors (`EBUSY`/`EPERM`/`EACCES`), plus actionable lock-holder hints in both single and batch deletion.
- [x] **`stablyai/orca#54579` & `#86003` — Read-Only SQLite & Free-Disk Visibility** (`v0.3.0`): Added read-only `fs.stat` size visibility for Orca SQLite files (`agent-session-domain.db`, stale `agent-session-journal.db`, `*.db*`) in the Storage tab and an optional `lowDiskWarningGB` free-disk warning threshold via `fs.statfs`. Strictly read-only: never opens, vacuums, or deletes live DB files.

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
