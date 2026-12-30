# ADR-0001: Foreground Safety Gate Scope & Permanent Non-Goals

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

Multi-agent development in Orca rapidly accumulates git worktrees, dirty leftover folders, and local caches. Orca core already evolves native background workspace cleanup (`Workspace Cleanup`, `orca.yaml` lifecycle policies, and native sidebar workspace management). If this plugin attempts to duplicate background auto-deletion or mutate Orca's internal workspace tree, it will conflict with Orca core, increase accidental data-loss risk, and bloat maintenance scope.

## Decision

Position **Orca Workspace Hygiene** permanently as a **foreground, explainable safety gate and local storage observability workbench**:

1. **Complement Orca Native Auto-Cleanup**: Leave unattended scheduled deletion, retention policies, and `orca.yaml` rule engines to Orca Core.
2. **Human-in-the-Loop Foreground Action**: Surface clear worktree classifications, occupancy conflicts, dirty diffs, and disk usage inside the 320-480px sidebar, requiring explicit human confirmation before any removal.
3. **Permanent Non-Goals**:
   - Unattended background deletion or scheduled cleanup jobs.
   - Mutating Orca internal SQLite databases, session stores, or sidebar workspace trees.
   - Bulk Bot/Agent chat session cleanup or workspace archiving.
   - Disabling Orca's automatic worktree creation.
   - Full Git GUI workflows (commit/rebase/merge/stash editors).
   - LLM-based classification or external network telemetry.

## Consequences

- **Positive**: Clear separation of concerns with Orca Core; high user trust because nothing disappears silently; small, maintainable TypeScript codebase.
- **Trade-offs**: Users who want zero-touch scheduled deletion must use Orca's native cleanup settings rather than this plugin.

## Scope Gate Check

- [x] Zero-token & zero external network
- [x] Zero silent deletion (foreground human confirmation)
- [x] Public Orca CLI/API & read-only local diagnostics only
- [x] Fits 320-480px sidebar & lightness budget
