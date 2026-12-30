# ADR-0002: Zero-Token Execution & Safety Guardrails

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

A workspace cleanup tool operates near irreplaceable uncommitted code, active AI agent sessions, and Orca's local application state. Calling LLMs for cleanup heuristics adds cost, latency, and non-determinism, while writing to Orca's internal storage risks corrupting live sessions. Additionally, as a public MIT repository, governance and runtime code must remain strictly decoupled from any contributor's private machine paths or internal workflows.

## Decision

Enforce strict deterministic execution and defense-in-depth guardrails at the Worker layer:

1. **Pure TypeScript, Zero Token, Zero External Network**: All classification, disk sizing, and reminder logic runs deterministically via local `orca` and `git` CLI calls (`shell: false`, argument arrays only) with zero outbound HTTP requests and zero LLM usage.
2. **Hard Worker-Side Locks**: Re-verify worktree state immediately before every single or batch deletion. Permanently block removal of main repository roots and `working` / active-agent worktrees, and guard unpushed (`ahead`) work from silent reclaim.
3. **Mandatory `.patch` Backup & Branch Preservation**: Dirty worktree deletion defaults to exporting a `.patch` backup before removal. Unmerged local branches are preserved by default unless the user explicitly opts into `--delete-branch` during confirmation.
4. **Strictly Read-Only Orca SQLite Inspection**: Storage diagnostics may measure file sizes of Orca SQLite databases (such as `agent-session-*.db`) in read-only mode to surface disk bloat, but must **never** open them for writes, run `VACUUM`, or delete database/account/vault files. Automated cache cleanup remains restricted to the hardcoded stateless cache whitelist (`logs`, `acp-temp`, `Cache`, `Code Cache`, `GPUCache`).
5. **Public/Private Separation**: Keep repository governance, docs, tests, and UI copy 100% generic and cross-platform — zero personal usernames, local absolute paths, private host aliases, or internal organization workflows.

## Consequences

- **Positive**: Predictable, instant, offline-safe behavior; strong protection against accidental data loss or Orca state corruption; safe public open-source posture.
- **Trade-offs**: Some edge cases (e.g., compacting bloated Orca SQLite files) are intentionally reported as read-only diagnostics with guidance rather than automated one-click fixes.

## Scope Gate Check

- [x] Zero-token & zero external network
- [x] Zero silent deletion (foreground human confirmation)
- [x] Public Orca CLI/API & read-only local diagnostics only
- [x] Fits 320-480px sidebar & lightness budget
